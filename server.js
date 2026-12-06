import 'dotenv/config';
import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import YahooFinance from 'yahoo-finance2';
import fs from 'fs';
import {
    initializeDatabase,
    addPriceHistory,
    getPriceHistory,
    getLatestPrice,
    pruneOldPriceHistory,
} from './db.js';
import { networkInterfaces } from 'os';
import { calculatePriceFromQuote, formatApiResponse, formatCachedResponse } from './lib/priceCalculation.js';
import { parseConfigFile, diffWatchlist, configLayoutSignature } from './lib/configLoader.js';
import { getAppVersion } from './lib/version.js';
import { computeBxPayload, BX_MIN_BARS } from './lib/bxTrender.js';
import { buildEarningsPayload } from './lib/earnings.js';
import { createTastytrade } from './lib/tastytrade/index.js';
import { buildIvrPayload, parseIvrSymbols } from './lib/ivr.js';

const app = express();
app.disable('x-powered-by');

// Security headers for all responses
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    next();
});

// Read-only tastytrade market data (OAuth). Idle when not configured.
app.locals.tastytrade = createTastytrade({ env: process.env });

// Create our directory path constants
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Version info (resolved once at startup)
const appVersion = getAppVersion({ dirname: __dirname, env: process.env });
console.log(`App version: ${appVersion.commitHash} (built ${appVersion.buildTimestamp})`);

// Config state
const configPath = process.env.CONFIG_PATH || path.join(__dirname, 'config.yaml');
let watchlist = [];
let watchlistSet = new Set();
let sections = [];
let config;
let watchlistVersion = 0;
let lastLayoutSignature = '';
let cryptoSymbols = [];
let cryptoTickers = [];
// Maps a normalised display name → { displayName, marketState }
let marketStates = new Map();

// Yahoo Finance exchange codes → human-readable display names.
// Codes that share a display name are intentionally merged into one pill
// (e.g. NMS/NGM/NCM are all NASDAQ tiers but the same exchange operationally).
// NYSE Arca (PCX) opens/closes with NYSE so we fold it in — no need for a
// separate pill that would confuse users.
const EXCHANGE_DISPLAY = {
    // US
    NMS: 'NASDAQ', NGM: 'NASDAQ', NCM: 'NASDAQ',
    NYQ: 'NYSE', PCX: 'NYSE', ASE: 'NYSE',
    // UK
    LSE: 'London',
    // Europe
    HEL: 'Helsinki', STO: 'Stockholm', CPH: 'Copenhagen', OSL: 'Oslo',
    ETR: 'XETRA', PAR: 'Euronext Paris', AMS: 'Euronext AMS',
    MCE: 'Madrid', MIL: 'Milan', SWX: 'SIX Swiss',
    // Asia-Pacific
    TYO: 'Tokyo', OSA: 'Osaka', HKG: 'Hong Kong',
    SGX: 'Singapore', ASX: 'ASX', TAI: 'Taiwan',
    BSE: 'BSE India', NSE: 'NSE India',
    // Americas
    TSX: 'TSX', SAO: 'B3',
};

// OTC/Pink Sheet exchanges are skipped entirely. ADRs like RYCEY/TOTDY trade on
// these during US hours — identical to NYSE/NASDAQ hours already shown — so
// an "OTC Markets" pill is redundant and misleading (users expect the
// underlying exchange, e.g. London or Tokyo, not a US OTC wrapper).
// Yahoo Finance uses several codes for OTC tiers; we catch them by code and
// also by fullExchangeName as a fallback for any codes not listed here.
const SKIP_EXCHANGES = new Set([
    'PNK',     // OTC Pink tier
    'OQB',     // OTC OTCQB tier
    'OTCMKTS', // generic OTC Markets code
    'OTCPK', 'OTCQB', 'OTCQX', 'OBB', 'OTC', 'OTCBB',
    'CCC',     // Crypto (24/7, no meaningful market open/close state)
]);

function isOtcExchange(exchange, fullExchangeName) {
    if (SKIP_EXCHANGES.has(exchange)) return true;
    const name = fullExchangeName ?? '';
    return name.includes('OTC') || name.toLowerCase().includes('pink');
}

const SYMBOL_RE = /^[A-Za-z0-9.^=-]{1,20}$/;
function isValidSymbol(symbol) {
    return typeof symbol === 'string' && SYMBOL_RE.test(symbol);
}

// Bounded Map helper to avoid unbounded memory growth on arbitrary symbol queries
function setBounded(map, key, value, maxSize = 250) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > maxSize) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
    }
}

async function runWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (nextIndex < items.length) {
            const idx = nextIndex++;
            results[idx] = await fn(items[idx], idx);
        }
    });
    await Promise.all(workers);
    return results;
}

// Initialize database and caches
let db = null;
const latestPrices = new Map(); // symbol -> enriched snapshot { price, change, changePercent, companyName, fundamentals, extendedHours, marketState, exchange, fullExchangeName, timestamp, fetchedAt, fromCache, response }
const lastDbWrite = new Map();  // symbol -> { price, marketState, writtenAt }
const bxCache = new Map();      // symbol -> { fetchedAt, payload }
const bxInflight = new Map();   // symbol -> Promise
const earningsCache = new Map();    // symbol -> { fetchedAt, payload }
const earningsInflight = new Map(); // symbol -> Promise

const BX_CACHE_TTL_MS = 60 * 60 * 1000;          // 1 hour
const EARNINGS_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const QUOTE_POLL_INTERVAL_MS = 30 * 1000;         // 30s batched server refresh
const QUOTE_FRESH_MS = 25 * 1000;                 // /api/stock/:symbol reuses fresh server cache
const DB_HEARTBEAT_MS = 5 * 60 * 1000;            // Always record at least every 5m even if unchanged
const QUOTE_BATCH_SIZE = 25;
const RETENTION_DAYS = Number(process.env.PRICE_HISTORY_RETENTION_DAYS) || 30;

// Load (or reload) the configuration file
function loadConfig({ initial = false } = {}) {
    try {
        const result = parseConfigFile(configPath);
        const newWatchlist = result.watchlist;
        const newConfig = result.config;
        const newSignature = configLayoutSignature(result);

        if (!initial) {
            const diff = diffWatchlist(watchlist, newWatchlist);
            const layoutChanged = newSignature !== lastLayoutSignature;
            if (!diff.changed && !layoutChanged) {
                console.log('Config file changed but watchlist and layout are identical, skipping reload');
                return;
            }
            console.log(`Config changed — added: [${diff.added}], removed: [${diff.removed}], layoutChanged: ${layoutChanged}`);

            // Clean up caches for removed symbols
            for (const symbol of diff.removed) {
                latestPrices.delete(symbol);
                lastDbWrite.delete(symbol);
                bxCache.delete(symbol);
                earningsCache.delete(symbol);
            }

            // Reset market states — will repopulate on the immediate poll below
            marketStates.clear();

            watchlist = newWatchlist;
            watchlistSet = new Set(newWatchlist);
            sections = result.sections;
            config = newConfig;
            cryptoSymbols = result.cryptoSymbols ?? [];
            cryptoTickers = result.cryptoTickers ?? [];
            lastLayoutSignature = newSignature;
            watchlistVersion++;

            console.log('Successfully reloaded configuration file');
            console.log('Loaded watchlist contains', watchlist.length, 'items:', watchlist);

            // Hydrate DB fallback for newly added symbols, then restart the poll schedule
            if (db && diff.added.length > 0) {
                loadInitialPricesForSymbols(diff.added).catch((err) => {
                    console.error('Error loading initial prices for added symbols:', err);
                });
            }
            calculateUpdateSchedule();
            return;
        }

        watchlist = newWatchlist;
        watchlistSet = new Set(newWatchlist);
        sections = result.sections;
        config = newConfig;
        cryptoSymbols = result.cryptoSymbols ?? [];
        cryptoTickers = result.cryptoTickers ?? [];
        lastLayoutSignature = newSignature;
        watchlistVersion++;

        console.log('Successfully loaded configuration file');
        console.log('Loaded watchlist contains', watchlist.length, 'items:', watchlist);
    } catch (error) {
        if (error.code === 'ENOENT') {
            console.error('Configuration file not found at:', configPath);
        } else if (error.name === 'YAMLException') {
            console.error('YAML parsing error in config file:', error.message);
        } else {
            console.error('Unexpected error loading config:', error.message);
        }

        if (initial) {
            process.exit(1);
        }
        // On reload failure, keep existing config running
    }
}

// Initial config load (exits on failure)
loadConfig({ initial: true });

const PORT = process.env.PORT || config.server?.port || 3000;

// Initialize Yahoo Finance
function createYahooFinanceClient() {
    const mockData = process.env.YAHOO_FINANCE_MOCK_DATA;
    if (!mockData) {
        return new YahooFinance();
    }

    let quoteResponses;
    try {
        quoteResponses = JSON.parse(mockData);
    } catch (error) {
        throw new Error(
            `Invalid YAHOO_FINANCE_MOCK_DATA: expected JSON object mapping symbols to quote responses (${error.message})`,
            { cause: error }
        );
    }

    if (!quoteResponses || typeof quoteResponses !== 'object' || Array.isArray(quoteResponses)) {
        throw new Error('Invalid YAHOO_FINANCE_MOCK_DATA: expected JSON object mapping symbols to quote responses');
    }

    return {
        async quote(symbolOrSymbols) {
            if (Array.isArray(symbolOrSymbols)) {
                return symbolOrSymbols
                    .filter((s) => s in quoteResponses)
                    .map((s) => quoteResponses[s]);
            }
            if (!(symbolOrSymbols in quoteResponses)) {
                throw new Error(`No mock Yahoo Finance quote configured for symbol ${symbolOrSymbols}`);
            }
            return quoteResponses[symbolOrSymbols];
        }
    };
}

const yahooFinance = createYahooFinanceClient();

// ---- BX Trender (short-term) fetch ----
function dateOnlyISO(d) {
    const dt = d instanceof Date ? d : new Date(d);
    // Use UTC calendar date from Yahoo bar timestamps
    return dt.toISOString().slice(0, 10);
}

/**
 * Fetch ~1y of adjusted daily closes via yahoo-finance2 chart().
 * Deduplicates duplicate bars for the same calendar date (keeping the latest).
 * @returns {Promise<{ dates: string[], closes: number[] }>}
 */
async function fetchAdjustedDailyCloses(symbol) {
    if (typeof yahooFinance.chart !== 'function') {
        throw new Error('Yahoo chart API unavailable (mock client?)');
    }
    const period1 = new Date();
    period1.setFullYear(period1.getFullYear() - 1);
    const result = await yahooFinance.chart(symbol, {
        period1,
        interval: '1d',
    });
    const quotes = result?.quotes ?? [];
    const byDate = new Map();
    for (const q of quotes) {
        const adj = q.adjclose ?? q.close;
        if (typeof adj !== 'number' || !Number.isFinite(adj) || !q.date) continue;
        byDate.set(dateOnlyISO(q.date), adj);
    }
    const dates = [...byDate.keys()];
    const closes = [...byDate.values()];
    return { dates, closes };
}

async function fetchCalendarEvents(symbol) {
    if (typeof yahooFinance.quoteSummary !== 'function') {
        throw new Error('Yahoo quoteSummary API unavailable (mock client?)');
    }
    const result = await yahooFinance.quoteSummary(symbol, { modules: ['calendarEvents'] });
    return result?.calendarEvents ?? null;
}

async function getEarningsPayloadForSymbol(symbol) {
    const cached = earningsCache.get(symbol);
    if (cached && Date.now() - cached.fetchedAt < EARNINGS_CACHE_TTL_MS) {
        return cached.payload;
    }
    if (earningsInflight.has(symbol)) {
        return earningsInflight.get(symbol);
    }
    const promise = (async () => {
        try {
            const calendarEvents = await fetchCalendarEvents(symbol);
            const payload = buildEarningsPayload(symbol, calendarEvents);
            setBounded(earningsCache, symbol, { fetchedAt: Date.now(), payload });
            return payload;
        } catch (error) {
            console.error('Earnings fetch failed for', symbol, error.message);
            const empty = { symbol, date: null, label: null, isEstimate: false };
            setBounded(earningsCache, symbol, {
                fetchedAt: Date.now() - EARNINGS_CACHE_TTL_MS + 30 * 60 * 1000,
                payload: empty,
            });
            return empty;
        } finally {
            earningsInflight.delete(symbol);
        }
    })();
    earningsInflight.set(symbol, promise);
    return promise;
}

async function getBxPayloadForSymbol(symbol) {
    const cached = bxCache.get(symbol);
    if (cached && Date.now() - cached.fetchedAt < BX_CACHE_TTL_MS) {
        return cached.payload;
    }
    if (bxInflight.has(symbol)) {
        return bxInflight.get(symbol);
    }
    const promise = (async () => {
        try {
            const { dates, closes } = await fetchAdjustedDailyCloses(symbol);
            const payload = computeBxPayload(symbol, dates, closes, { minBars: BX_MIN_BARS });
            setBounded(bxCache, symbol, { fetchedAt: Date.now(), payload });
            return payload;
        } catch (error) {
            console.error('BX Trender fetch failed for', symbol, error.message);
            const empty = { symbol, asOf: null, bxShort: null, direction: null, magnitude: null, history: [] };
            // Short negative cache to avoid hammering on repeated failures
            setBounded(bxCache, symbol, {
                fetchedAt: Date.now() - BX_CACHE_TTL_MS + 5 * 60 * 1000,
                payload: empty,
            });
            return empty;
        } finally {
            bxInflight.delete(symbol);
        }
    })();
    bxInflight.set(symbol, promise);
    return promise;
}

async function loadInitialPricesForSymbols(symbols) {
    if (!db) return;
    for (const symbol of symbols) {
        try {
            const latest = await getLatestPrice(db, symbol);
            if (latest && typeof latest.price === 'number') {
                // Don't overwrite a fresher live quote if one already arrived
                if (latestPrices.has(symbol) && !latestPrices.get(symbol).fromCache) continue;
                const cachedEntry = {
                    price: latest.price,
                    change: latest.change ?? 0,
                    changePercent: latest.change_percent ?? 0,
                    marketState: latest.market_state ?? 'CLOSED',
                    companyName: symbol,
                    fundamentals: null,
                    extendedHours: {
                        isExtendedHours: false,
                        price: null,
                        change: null,
                        marketState: latest.market_state ?? 'CLOSED',
                    },
                    timestamp: latest.timestamp,
                    fetchedAt: 0,
                    fromCache: true,
                };
                cachedEntry.response = formatCachedResponse(symbol, cachedEntry);
                latestPrices.set(symbol, cachedEntry);
                console.log(`Loaded initial price for ${symbol} from database`);
            }
        } catch (error) {
            console.error(`Error loading initial price for ${symbol}:`, error);
        }
    }
}

// Store a live Yahoo quote into memory, marketStates, and (when needed) SQLite
async function recordLiveQuote(symbol, quote, { persist = true } = {}) {
    const nowMs = Date.now();
    const timestamp = new Date(nowMs).toISOString();
    const priceData = calculatePriceFromQuote(quote);
    const response = formatApiResponse(quote, { timestamp });

    const entry = {
        price: priceData.finalPrice,
        change: priceData.finalChange,
        changePercent: priceData.finalChangePercent,
        regularMarketPrice: priceData.regularMarketPrice,
        regularMarketChange: priceData.regularMarketChange,
        regularMarketChangePercent: priceData.regularMarketChangePercent,
        isExtendedHours: priceData.isExtendedHours,
        extendedHoursPrice: priceData.extendedHoursPrice,
        extendedHoursChange: priceData.extendedHoursChange,
        extendedHours: response.extendedHours,
        companyName: response.companyName,
        fundamentals: response.fundamentals,
        marketState: priceData.marketState ?? null,
        exchange: quote.exchange ?? null,
        fullExchangeName: quote.fullExchangeName ?? null,
        timestamp,
        fetchedAt: nowMs,
        fromCache: false,
        response,
    };

    latestPrices.set(symbol, entry);

    if (entry.exchange && entry.marketState && !isOtcExchange(entry.exchange, entry.fullExchangeName)) {
        const displayName = EXCHANGE_DISPLAY[entry.exchange] ?? entry.fullExchangeName ?? entry.exchange;
        marketStates.set(displayName, { displayName, marketState: entry.marketState });
    }

    if (persist && db) {
        const prev = lastDbWrite.get(symbol);
        const shouldWrite = !prev
            || prev.price !== priceData.finalPrice
            || prev.marketState !== (priceData.marketState ?? null)
            || nowMs - prev.writtenAt >= DB_HEARTBEAT_MS;
        if (shouldWrite) {
            await addPriceHistory(
                db,
                symbol,
                priceData.finalPrice,
                priceData.finalChange,
                priceData.finalChangePercent,
                priceData.marketState ?? null
            );
            lastDbWrite.set(symbol, {
                price: priceData.finalPrice,
                marketState: priceData.marketState ?? null,
                writtenAt: nowMs,
            });
        }
    }

    return entry;
}

// Fetch quotes for a list of symbols in batches, falling back to per-symbol on batch errors
async function fetchQuotesForSymbols(symbols) {
    const quotesBySymbol = new Map();
    for (let i = 0; i < symbols.length; i += QUOTE_BATCH_SIZE) {
        const chunk = symbols.slice(i, i + QUOTE_BATCH_SIZE);
        try {
            const raw = await yahooFinance.quote(chunk);
            const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
            for (const q of list) {
                if (q && q.symbol) quotesBySymbol.set(q.symbol, q);
            }
        } catch (batchErr) {
            console.warn(`Batch quote fetch failed (${batchErr.message}), falling back to per-symbol`);
            await runWithConcurrency(chunk, 4, async (sym) => {
                try {
                    const q = await yahooFinance.quote(sym);
                    if (q) quotesBySymbol.set(sym, q);
                } catch (symErr) {
                    console.error(`Error updating ${sym}:`, symErr.message);
                }
            });
        }
    }
    return quotesBySymbol;
}

// Request scheduling (batched, non-overlapping)
let updateInterval = null;
let pollGeneration = 0;
let pollInFlight = false;

async function pollWatchlistOnce(gen) {
    if (pollInFlight || watchlist.length === 0) return;
    pollInFlight = true;
    try {
        const symbols = [...watchlist];
        const quotes = await fetchQuotesForSymbols(symbols);
        if (gen !== pollGeneration) return; // Config reloaded mid-flight

        let updatedCount = 0;
        for (const sym of symbols) {
            if (!watchlistSet.has(sym)) continue;
            const quote = quotes.get(sym);
            if (!quote) continue;
            try {
                await recordLiveQuote(sym, quote, { persist: true });
                updatedCount++;
            } catch (err) {
                console.error(`Error recording quote for ${sym}:`, err.message);
            }
        }
        if (updatedCount > 0) {
            console.log(`Updated ${updatedCount}/${symbols.length} symbols at ${new Date().toLocaleTimeString()}`);
        }
    } finally {
        pollInFlight = false;
    }
}

function calculateUpdateSchedule() {
    // Always clear any existing timer first (including when watchlist becomes empty)
    if (updateInterval) {
        clearInterval(updateInterval);
        updateInterval = null;
    }
    pollGeneration++;
    const gen = pollGeneration;

    const stockCount = watchlist.length;
    if (stockCount === 0) return;

    console.log(`Update schedule:
        - Symbols to update: ${stockCount}
        - Batch refresh interval: ${QUOTE_POLL_INTERVAL_MS}ms`);

    updateInterval = setInterval(() => {
        pollWatchlistOnce(gen);
    }, QUOTE_POLL_INTERVAL_MS);

    // Run an immediate batch refresh so all cards & market pills populate right away
    pollWatchlistOnce(gen);
}

// Explicit static file allowlist — never serve config.yaml, data/stocks.db, server.js, etc.
const ALLOWED_STATIC_FILES = new Map([
    ['/', 'index.html'],
    ['/index.html', 'index.html'],
    ['/app.js', 'app.js'],
    ['/styles.css', 'styles.css'],
    ['/lib/formatters.js', path.join('lib', 'formatters.js')],
    ['/lib/bxStrip.js', path.join('lib', 'bxStrip.js')],
    ['/lib/bxSort.js', path.join('lib', 'bxSort.js')],
    ['/lib/earningsDays.js', path.join('lib', 'earningsDays.js')],
    ['/lib/ivrRow.js', path.join('lib', 'ivrRow.js')],
    ['/lib/ivrFilter.js', path.join('lib', 'ivrFilter.js')],
]);

app.get([...ALLOWED_STATIC_FILES.keys()], (req, res) => {
    const relPath = ALLOWED_STATIC_FILES.get(req.path);
    res.sendFile(path.join(__dirname, relPath));
});

app.use(express.json());

function serializeLatestPrices() {
    const out = {};
    for (const symbol of watchlist) {
        const entry = latestPrices.get(symbol);
        if (entry?.response) {
            out[symbol] = entry.response;
        }
    }
    return out;
}

// Single-request snapshot of all watchlist prices + market states (fast, served from memory)
app.get('/api/prices', (req, res) => {
    res.json({
        prices: serializeLatestPrices(),
        markets: [...marketStates.values()],
        watchlistVersion,
        asOf: new Date().toISOString(),
    });
});

// Endpoint to fetch stock data (reuses fresh server cache; falls back to cache on errors)
app.get('/api/stock/:symbol', async (req, res) => {
    const { symbol } = req.params;
    if (!isValidSymbol(symbol)) {
        res.status(400).json({ error: 'Invalid stock symbol' });
        return;
    }

    const cached = latestPrices.get(symbol);
    if (cached && !cached.fromCache && Date.now() - cached.fetchedAt < QUOTE_FRESH_MS) {
        res.json(cached.response);
        return;
    }

    try {
        const data = await yahooFinance.quote(symbol);
        if (!data) {
            if (cached) {
                res.json(formatCachedResponse(symbol, cached));
                return;
            }
            res.status(502).json({ error: 'Failed to fetch stock data' });
            return;
        }

        if (watchlistSet.has(symbol)) {
            const entry = await recordLiveQuote(symbol, data, { persist: true });
            res.json(entry.response);
            return;
        }

        res.json(formatApiResponse(data));
    } catch (error) {
        console.error('Error fetching stock data:', error.message);
        if (cached) {
            res.json(formatCachedResponse(symbol, cached));
            return;
        }
        res.status(500).json({ error: 'Failed to fetch stock data' });
    }
});

// Get price history for a symbol
app.get('/api/history/:symbol', async (req, res) => {
    const { symbol } = req.params;
    if (!isValidSymbol(symbol)) {
        res.status(400).json({ error: 'Invalid stock symbol' });
        return;
    }
    if (!db) {
        res.status(503).json({ error: 'Database initializing' });
        return;
    }
    try {
        const history = await getPriceHistory(db, symbol);
        res.json(history);
    } catch (error) {
        console.error('Error fetching price history:', error);
        res.status(500).json({ error: 'Failed to fetch price history' });
    }
});

// Get watchlist with full enriched initialPrices & current markets
app.get('/api/watchlist', (req, res) => {
    res.json({
        watchlist,
        sections,
        initialPrices: serializeLatestPrices(),
        markets: [...marketStates.values()],
        watchlistVersion,
        cryptoSymbols,
        cryptoTickers,
    });
});

// Version endpoint
app.get('/api/version', (req, res) => {
    res.json(appVersion);
});

// BX Trender (short-term) for watchlist cards (concurrency-limited & coalesced)
app.get('/api/bx-trender', async (req, res) => {
    try {
        const symbols = watchlist.filter((s) => !cryptoTickers.includes(s));
        const results = await runWithConcurrency(symbols, 5, (symbol) => getBxPayloadForSymbol(symbol));
        const bySymbol = {};
        for (const payload of results) {
            bySymbol[payload.symbol] = payload;
        }
        res.json({ bySymbol, asOf: new Date().toISOString() });
    } catch (error) {
        console.error('Error fetching BX Trender:', error);
        res.status(500).json({ error: 'Failed to fetch BX Trender' });
    }
});

app.get('/api/bx-trender/:symbol', async (req, res) => {
    const { symbol } = req.params;
    if (!isValidSymbol(symbol)) {
        res.status(400).json({ error: 'Invalid stock symbol' });
        return;
    }
    try {
        const payload = await getBxPayloadForSymbol(symbol);
        res.json(payload);
    } catch (error) {
        console.error('Error fetching BX Trender:', error);
        res.status(500).json({ error: 'Failed to fetch BX Trender' });
    }
});

// Next earnings for watchlist cards (concurrency-limited & coalesced)
app.get('/api/earnings', async (req, res) => {
    try {
        const symbols = watchlist.filter((s) => !cryptoTickers.includes(s));
        const results = await runWithConcurrency(symbols, 5, (symbol) => getEarningsPayloadForSymbol(symbol));
        const bySymbol = {};
        for (const payload of results) {
            bySymbol[payload.symbol] = payload;
        }
        res.json({ bySymbol, asOf: new Date().toISOString() });
    } catch (error) {
        console.error('Error fetching earnings:', error);
        res.status(500).json({ error: 'Failed to fetch earnings' });
    }
});

app.get('/api/earnings/:symbol', async (req, res) => {
    const { symbol } = req.params;
    if (!isValidSymbol(symbol)) {
        res.status(400).json({ error: 'Invalid stock symbol' });
        return;
    }
    try {
        const payload = await getEarningsPayloadForSymbol(symbol);
        res.json(payload);
    } catch (error) {
        console.error('Error fetching earnings:', error);
        res.status(500).json({ error: 'Failed to fetch earnings' });
    }
});

// IV Rank for watchlist cards (tastytrade market data). Always 200.
app.get('/api/ivr', async (req, res) => {
    try {
        const defaults = watchlist.filter((s) => !cryptoTickers.includes(s));
        const symbols = parseIvrSymbols(req.query.symbols, defaults)
            .filter(isValidSymbol)
            .slice(0, 100);
        res.json(await buildIvrPayload(app.locals.tastytrade, symbols));
    } catch {
        res.json({ available: false, source: 'tastytrade', bySymbol: {} });
    }
});

// Market status endpoint
app.get('/api/market-status', (req, res) => {
    res.json({ markets: [...marketStates.values()], asOf: new Date().toISOString() });
});

// Watch config file for changes
let activeWatcher = null;
let watcherDebounceTimer = null;
let watcherRestartTimer = null;

function watchConfigFile() {
    function onConfigChange() {
        if (watcherDebounceTimer) clearTimeout(watcherDebounceTimer);
        watcherDebounceTimer = setTimeout(() => {
            console.log('Config file change detected, reloading...');
            loadConfig();
        }, 500);
    }

    function startWatcher() {
        try {
            const watcher = fs.watch(configPath, (eventType) => {
                if (eventType === 'rename') {
                    // File was replaced (atomic save) — re-establish watcher
                    watcher.close();
                    activeWatcher = null;
                    watcherRestartTimer = setTimeout(startWatcher, 100);
                }
                onConfigChange();
            });
            activeWatcher = watcher;

            watcher.on('error', (err) => {
                console.error('Config watcher error:', err.message);
                watcher.close();
                activeWatcher = null;
                watcherRestartTimer = setTimeout(startWatcher, 5000);
            });
        } catch (err) {
            console.error('Failed to watch config file:', err.message);
            watcherRestartTimer = setTimeout(startWatcher, 5000);
        }
    }

    startWatcher();
}

let server = null;
let pruneInterval = null;

async function startServer() {
    db = await initializeDatabase();
    console.log('Database initialized');

    try {
        const pruned = await pruneOldPriceHistory(db, RETENTION_DAYS);
        if (pruned > 0) console.log(`Pruned ${pruned} price history rows older than ${RETENTION_DAYS} days`);
    } catch (err) {
        console.error('Error pruning old price history:', err.message);
    }

    pruneInterval = setInterval(() => {
        if (!db) return;
        pruneOldPriceHistory(db, RETENTION_DAYS).catch((err) => {
            console.error('Error pruning old price history:', err.message);
        });
    }, 24 * 60 * 60 * 1000);
    pruneInterval.unref?.();

    // Load latest known prices from DB before accepting traffic
    await loadInitialPricesForSymbols(watchlist);

    // Start the batched update schedule immediately (so live prices populate right away)
    calculateUpdateSchedule();

    server = app.listen(PORT, '0.0.0.0', () => {
        console.log(`Server running on http://0.0.0.0:${PORT}`);

        // Get local IP address for easy mobile testing
        const nets = networkInterfaces();
        for (const name of Object.keys(nets)) {
            for (const net of nets[name]) {
                // Skip over non-IPv4 and internal (i.e. 127.0.0.1) addresses
                if (net.family === 'IPv4' && !net.internal) {
                    console.log(`Access on your local network: http://${net.address}:${PORT}`);
                }
            }
        }

        // Start watching config file for hot-reload
        watchConfigFile();
    });
}

async function shutdown(signal) {
    console.log(`Received ${signal}, shutting down gracefully...`);
    if (updateInterval) clearInterval(updateInterval);
    if (pruneInterval) clearInterval(pruneInterval);
    if (watcherDebounceTimer) clearTimeout(watcherDebounceTimer);
    if (watcherRestartTimer) clearTimeout(watcherRestartTimer);
    if (activeWatcher) activeWatcher.close();
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    if (db) {
        await db.close().catch(() => {});
    }
    process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startServer().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
});
