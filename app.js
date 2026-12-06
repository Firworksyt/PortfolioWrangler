import { buildFundamentalsHTML } from './lib/formatters.js';
import { bxStripGeometry, renderBxStripSvg, formatBxValue, BX_STRIP_COLORS, bxBarColorKey } from './lib/bxStrip.js';
import { compareByAbsBx } from './lib/bxSort.js';
import { formatEarningsChip } from './lib/earningsDays.js';
import { formatIvrRow } from './lib/ivrRow.js';
import { ivrFilterState, passesIvrFilter } from './lib/ivrFilter.js';

let stocks = [];
let sections = [];
let cryptoSymbols = [];
let cryptoTickers = [];

const PRICE_POLL_INTERVAL = 15 * 1000;      // Fast local snapshot from server memory
const META_POLL_INTERVAL = 5 * 60 * 1000;   // BX, earnings, IVR, version check

let lastPrices = {};
let priceChart = null;
let currentWatchlistVersion = null;
let currentHistoryData = [];
let currentHistorySymbol = null;
let initialCommitHash = null;
let currentSort = localStorage.getItem('sort') ?? 'default';
let ivrAvailable = null; // null = unknown, true/false once /api/ivr responds
let updateToastShown = false;
let lastPricePollInFlight = false;
let lastMetaRefreshAt = 0;

const lastBx = {};
const lastIvr = {};

function clearRecord(obj) {
    for (const k of Object.keys(obj)) delete obj[k];
}

function escapeSelectorValue(value) {
    return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(value)
        : String(value).replace(/["\\]/g, '\\$&');
}

function showToast(message, { durationMs = 3500, sticky = false, iconClass = 'fas fa-circle-info' } = {}) {
    const toast = document.createElement('div');
    toast.className = 'update-toast';
    const icon = document.createElement('i');
    icon.className = iconClass;
    icon.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = message;
    toast.append(icon, text);
    document.body.appendChild(toast);
    requestAnimationFrame(() => requestAnimationFrame(() => toast.classList.add('show')));
    if (!sticky) {
        setTimeout(() => {
            toast.classList.remove('show');
            setTimeout(() => toast.remove(), 400);
        }, durationMs);
    }
    return toast;
}

// Dark mode initialization
const darkModeToggle = document.getElementById('darkModeToggle');
const prefersDarkScheme = window.matchMedia('(prefers-color-scheme: dark)');

function initializeDarkMode() {
    const savedTheme = localStorage.getItem('theme');
    if (savedTheme === 'dark' || savedTheme === 'light') {
        document.documentElement.setAttribute('data-theme', savedTheme);
    } else if (prefersDarkScheme.matches) {
        document.documentElement.setAttribute('data-theme', 'dark');
    }
    updateChartTheme();
}

darkModeToggle.addEventListener('click', () => {
    const currentTheme = document.documentElement.getAttribute('data-theme');
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', newTheme);
    localStorage.setItem('theme', newTheme);
    updateChartTheme();
});

function updateChartTheme() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    Chart.defaults.color = isDark ? '#e5e7eb' : '#1f2937';
    Chart.defaults.borderColor = isDark ? '#404040' : '#e5e7eb';

    if (priceChart) {
        priceChart.options.scales.x.grid.color = isDark ? '#404040' : '#e5e7eb';
        priceChart.options.scales.y.grid.color = isDark ? '#404040' : 'rgba(0,0,0,0.05)';
        priceChart.update();
    }
}

// Modal elements
const modal = document.getElementById('chart-modal');
const closeBtn = document.querySelector('#chart-modal .close');
const chartTitle = document.getElementById('chart-title');
const chartCanvas = document.getElementById('priceChart');
const chartEmptyState = document.getElementById('chart-empty-state');

function closeModal() {
    modal.style.display = 'none';
}

closeBtn.addEventListener('click', closeModal);
window.addEventListener('click', (event) => {
    if (event.target === modal) closeModal();
});
window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && modal.style.display === 'block') {
        closeModal();
    }
});

// Sort controls: buttons on wide screens, a dropdown on narrow ones. Both stay in sync.
const sortSelect = document.getElementById('sortSelect');
const VALID_SORTS = new Set(['default', 'gainers', 'losers', 'alpha', 'bx']);
if (!VALID_SORTS.has(currentSort)) currentSort = 'default';

function setSort(value) {
    currentSort = VALID_SORTS.has(value) ? value : 'default';
    localStorage.setItem('sort', currentSort);
    document.querySelectorAll('.sort-btn').forEach(b => b.classList.toggle('active', b.dataset.sort === currentSort));
    if (sortSelect) sortSelect.value = currentSort;
    applySortToContainer();
}

document.querySelectorAll('.sort-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.sort === currentSort);
    btn.addEventListener('click', () => setSort(btn.dataset.sort));
});

if (sortSelect) {
    sortSelect.value = currentSort;
    sortSelect.addEventListener('change', () => setSort(sortSelect.value));
}

// IVR range filter: [min] – [max], applied live and saved like the sort choice.
const ivrFilterEl = document.getElementById('ivr-filter');
const ivrMinInput = document.getElementById('ivrMin');
const ivrMaxInput = document.getElementById('ivrMax');
const emptyFilterState = document.getElementById('empty-filter-state');
const clearIvrFilterBtn = document.getElementById('clearIvrFilter');

if (ivrMinInput && ivrMaxInput) {
    ivrMinInput.value = localStorage.getItem('ivrMin') ?? '';
    ivrMaxInput.value = localStorage.getItem('ivrMax') ?? '';
    const onIvrInput = () => {
        localStorage.setItem('ivrMin', ivrMinInput.value);
        localStorage.setItem('ivrMax', ivrMaxInput.value);
        applyIvrFilter();
    };
    ivrMinInput.addEventListener('input', onIvrInput);
    ivrMaxInput.addEventListener('input', onIvrInput);
}

if (clearIvrFilterBtn && ivrMinInput && ivrMaxInput) {
    clearIvrFilterBtn.addEventListener('click', () => {
        ivrMinInput.value = '';
        ivrMaxInput.value = '';
        localStorage.removeItem('ivrMin');
        localStorage.removeItem('ivrMax');
        applyIvrFilter();
    });
}

function applyIvrFilter() {
    if (!ivrMinInput || !ivrMaxInput) return;

    // If tastytrade is explicitly unavailable, hide the filter control and never blank out cards.
    if (ivrAvailable === false) {
        if (ivrFilterEl) ivrFilterEl.hidden = true;
        const container = document.getElementById('stocks-container');
        if (container) {
            container.querySelectorAll('.stock-card.ivr-filtered-out').forEach(c => c.classList.remove('ivr-filtered-out'));
            if (currentSort === 'default') {
                container.querySelectorAll('.section-header').forEach(h => { h.style.display = ''; });
            }
        }
        if (emptyFilterState) emptyFilterState.hidden = true;
        return;
    }

    if (ivrFilterEl) ivrFilterEl.hidden = false;

    const state = ivrFilterState(ivrMinInput.value, ivrMaxInput.value);
    [ivrMinInput, ivrMaxInput].forEach(el => {
        el.classList.toggle('invalid', state.invalid);
        if (state.invalid) el.setAttribute('aria-invalid', 'true');
        else el.removeAttribute('aria-invalid');
    });

    const container = document.getElementById('stocks-container');
    if (!container) return;

    const cards = [...container.querySelectorAll('.stock-card[data-symbol]')];
    let visibleCount = 0;

    // Don't filter cards before /api/ivr has responded once
    const effectiveState = ivrAvailable === true ? state : { ...state, active: false };

    cards.forEach(card => {
        const show = passesIvrFilter(lastIvr[card.dataset.symbol], effectiveState);
        card.classList.toggle('ivr-filtered-out', !show);
        if (show) visibleCount++;
    });

    // In the sectioned (default) view, hide a section header when none of its cards pass.
    if (currentSort === 'default') {
        container.querySelectorAll('.section-header').forEach((header) => {
            const idx = header.dataset.sectionIndex;
            const hasVisible = container.querySelector(`.stock-card[data-section-index="${idx}"]:not(.ivr-filtered-out)`);
            header.style.display = effectiveState.active && !hasVisible ? 'none' : '';
        });
    }

    if (emptyFilterState) {
        emptyFilterState.hidden = !(effectiveState.active && cards.length > 0 && visibleCount === 0);
    }
}

// Range buttons
document.querySelectorAll('.range-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.range-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const hours = btn.dataset.hours ? parseFloat(btn.dataset.hours) : null;
        renderChart(filterByHours(currentHistoryData, hours));
    });
});

function filterByHours(data, hours) {
    if (!hours) return data;
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
    return data.filter(d => new Date(d.timestamp) >= cutoff);
}

function formatChartLabel(timestamp, spansMultipleDays) {
    const date = new Date(timestamp);
    if (spansMultipleDays) {
        return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    }
    return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

// Maps Yahoo marketState values to display style for the session bar
function marketStateStyle(state, isDark) {
    switch (state) {
        case 'REGULAR':
            return { label: 'Open', color: '#16a34a', text: '#ffffff' };
        case 'PRE':
            return { label: 'Pre-market', color: '#d97706', text: '#ffffff' };
        case 'POST':
            return { label: 'After hours', color: '#7c3aed', text: '#ffffff' };
        case null:
        case undefined:
            return { label: 'No data', color: isDark ? '#2e2e2e' : '#f3f4f6', text: isDark ? '#6b7280' : '#9ca3af' };
        default: // CLOSED, PREPRE, POSTPOST, and anything unexpected
            return { label: 'Closed', color: isDark ? '#4b5563' : '#d1d5db', text: isDark ? '#e5e7eb' : '#374151' };
    }
}

// Inline Chart.js plugin: draws a segmented market-session bar below the x-axis
function marketStateBarPlugin(states) {
    return {
        id: 'marketStateBar',
        afterDraw(chart) {
            if (!states || states.length < 2) return;
            const { ctx, chartArea, scales } = chart;
            const x = scales.x;
            const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
            const barTop = x.bottom + 6;
            const barHeight = 14;

            // Group consecutive points that share a display label
            const segments = [];
            for (let i = 0; i < states.length; i++) {
                const style = marketStateStyle(states[i], isDark);
                const prev = segments[segments.length - 1];
                if (prev && prev.label === style.label) prev.end = i;
                else segments.push({ start: i, end: i, ...style });
            }

            const px = i => x.getPixelForValue(i);
            const mid = (a, b) => (px(a) + px(b)) / 2;

            ctx.save();
            for (const s of segments) {
                const left = s.start === 0 ? chartArea.left : mid(s.start - 1, s.start);
                const right = s.end === states.length - 1 ? chartArea.right : mid(s.end, s.end + 1);
                ctx.fillStyle = s.color;
                ctx.beginPath();
                ctx.roundRect(left, barTop, Math.max(right - left - 1, 1), barHeight, 3);
                ctx.fill();

                ctx.font = '10px system-ui, sans-serif';
                if (right - left > ctx.measureText(s.label).width + 12) {
                    ctx.fillStyle = s.text;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(s.label, (left + right) / 2, barTop + barHeight / 2 + 0.5);
                }
            }
            ctx.restore();
        }
    };
}

function renderChart(data) {
    if (priceChart) {
        priceChart.destroy();
        priceChart = null;
    }

    if (!data || data.length === 0) {
        if (chartCanvas) chartCanvas.hidden = true;
        if (chartEmptyState) chartEmptyState.hidden = false;
        return;
    }

    if (chartEmptyState) chartEmptyState.hidden = true;
    if (chartCanvas) chartCanvas.hidden = false;

    const first = new Date(data[0].timestamp);
    const last = new Date(data[data.length - 1].timestamp);
    const spansMultipleDays = first.toDateString() !== last.toDateString();

    const labels = data.map(d => formatChartLabel(d.timestamp, spansMultipleDays));
    const prices = data.map(d => d.price);
    const states = data.map(d => d.market_state ?? null);

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const ctx = chartCanvas.getContext('2d');
    priceChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels,
            datasets: [{
                label: `${currentHistorySymbol} Price`,
                data: prices,
                borderColor: '#2563eb',
                backgroundColor: 'rgba(37, 99, 235, 0.1)',
                borderWidth: 2,
                pointRadius: 1,
                fill: true,
                tension: 0.4
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            layout: { padding: { bottom: 24 } },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        afterLabel: (item) => {
                            const s = states[item.dataIndex];
                            return s ? `Market: ${marketStateStyle(s, false).label}` : '';
                        }
                    }
                }
            },
            scales: {
                x: {
                    display: true,
                    ticks: {
                        maxTicksLimit: 8,
                        maxRotation: 0
                    },
                    grid: { display: false }
                },
                y: {
                    display: true,
                    title: { display: true, text: 'Price ($)' },
                    grid: {
                        color: isDark ? '#404040' : 'rgba(0, 0, 0, 0.05)'
                    }
                }
            },
            interaction: { intersect: false, mode: 'index' }
        },
        plugins: [marketStateBarPlugin(states)]
    });
}

function makeInteractive(el, onActivate) {
    el.setAttribute('role', 'button');
    el.setAttribute('tabindex', '0');
    el.addEventListener('click', onActivate);
    el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onActivate();
        }
    });
}

function createCryptoPill(symbol, ticker) {
    const pill = document.createElement('div');
    pill.className = 'crypto-pill';
    pill.setAttribute('data-symbol', ticker);
    pill.setAttribute('data-crypto-symbol', symbol);
    makeInteractive(pill, () => showPriceHistory(ticker));

    const img = document.createElement('img');
    img.className = 'crypto-logo';
    img.src = `https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/32/color/${encodeURIComponent(symbol.toLowerCase())}.png`;
    img.alt = symbol;
    img.addEventListener('error', () => { img.style.display = 'none'; });

    const symEl = document.createElement('span');
    symEl.className = 'crypto-symbol';
    symEl.textContent = symbol;

    const priceEl = document.createElement('span');
    priceEl.className = 'crypto-price';
    priceEl.textContent = '…';

    const changeEl = document.createElement('span');
    changeEl.className = 'crypto-change';
    changeEl.textContent = '…';

    pill.append(img, symEl, priceEl, changeEl);
    return pill;
}

function renderCryptoBar() {
    const bar = document.getElementById('crypto-container');
    bar.replaceChildren();
    if (cryptoSymbols.length === 0) {
        bar.style.display = 'none';
        return;
    }
    bar.style.display = '';
    cryptoSymbols.forEach((symbol, i) => bar.appendChild(createCryptoPill(symbol, cryptoTickers[i])));
}

function displayCryptoPrice(symbol, ticker, payload) {
    const quote = payload?.['Global Quote'];
    if (!quote) return;
    const pills = document.querySelectorAll(`.crypto-pill[data-symbol="${escapeSelectorValue(ticker)}"]`);
    if (pills.length === 0) return;

    const price = parseFloat(quote['05. price']);
    const change = parseFloat(quote['09. change']);
    const changePct = parseFloat(quote['10. change percent']);
    if (!Number.isFinite(price)) return;

    const safeChange = Number.isFinite(change) ? change : 0;
    const safeChangePct = Number.isFinite(changePct) ? changePct : 0;

    const priceStr = price >= 1
        ? '$' + price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : '$' + price.toFixed(6);
    const sign = safeChangePct > 0 ? '+' : '';

    pills.forEach((pill) => {
        pill.querySelector('.crypto-price').textContent = priceStr;
        const changeEl = pill.querySelector('.crypto-change');
        changeEl.textContent = `${sign}${safeChangePct.toFixed(2)}%`;
        changeEl.className = 'crypto-change ' + (safeChange >= 0 ? 'positive' : 'negative');
        pill.classList.toggle('pill-positive', safeChange > 0);
        pill.classList.toggle('pill-negative', safeChange < 0);
    });
}

function createStockCard(symbol) {
    const stockCard = document.createElement('div');
    stockCard.className = 'stock-card';
    stockCard.setAttribute('data-symbol', symbol);
    makeInteractive(stockCard, () => showPriceHistory(symbol));

    stockCard.innerHTML = `
        <div class="card-header">
            <h2 class="card-symbol"></h2>
            <div class="card-badges">
                <span class="extended-hours-badge" hidden></span>
                <span class="earnings-badge" hidden></span>
            </div>
        </div>
        <div class="company-name">Loading...</div>
        <div class="stock-price">…</div>
        <div class="stock-details">
            <div class="change-info">…</div>
            <div class="last-updated">…</div>
        </div>
        <div class="ivr-row" hidden>
            <span class="ivr-label">IVR <span class="ivr-value"></span></span>
            <div class="ivr-gauge"><div class="ivr-fill"></div><div class="ivr-tick"></div></div>
            <span class="ivr-iv"></span>
        </div>
        <div class="bx-trender" hidden>
            <div class="bx-head">
                <span class="bx-label">BX · 10D</span>
                <span class="bx-tag"></span>
            </div>
            <div class="bx-strip" hidden>
                <div class="bx-strip-plot"></div>
                <div class="bx-axis"></div>
            </div>
        </div>
    `;
    stockCard.querySelector('.card-symbol').textContent = symbol;
    return stockCard;
}

function applyPriceMap(priceMap) {
    if (!priceMap) return;
    for (const [symbol, payload] of Object.entries(priceMap)) {
        if (!payload?.['Global Quote']) continue;
        const cryptoIdx = cryptoTickers.indexOf(symbol);
        if (cryptoIdx !== -1) {
            displayCryptoPrice(cryptoSymbols[cryptoIdx], symbol, payload);
        } else {
            displayStockPrice(symbol, payload);
        }
    }
}

function buildWatchlistDOM(data) {
    stocks = data.watchlist || [];
    sections = data.sections || [{ name: null, stocks }];
    currentWatchlistVersion = data.watchlistVersion;
    cryptoSymbols = data.cryptoSymbols ?? [];
    cryptoTickers = data.cryptoTickers ?? [];

    lastPrices = {};
    clearRecord(lastBx);
    clearRecord(lastIvr);

    renderCryptoBar();
    if (Array.isArray(data.markets)) {
        updateMarketStatusBar(data.markets);
    }

    const container = document.getElementById('stocks-container');
    container.replaceChildren();

    sections.forEach((section, i) => {
        if (section.name !== null) {
            const header = document.createElement('div');
            header.className = 'section-header';
            header.dataset.sectionIndex = String(i);
            header.textContent = section.name;
            container.appendChild(header);
        }
        (section.stocks || []).forEach(symbol => {
            const stockCard = createStockCard(symbol);
            stockCard.dataset.sectionIndex = String(i);
            container.appendChild(stockCard);
        });
    });

    if (data.initialPrices) {
        applyPriceMap(data.initialPrices);
    }

    applySortToContainer();
}

async function loadWatchlist() {
    try {
        const response = await fetch('/api/watchlist');
        if (!response.ok) return;
        const data = await response.json();
        buildWatchlistDOM(data);

        // Fetch auxiliary card data in parallel
        fetchBxTrender();
        fetchEarnings();
        fetchIvr();
        lastMetaRefreshAt = Date.now();

        // If any symbols were missing live prices (e.g., server just booted), do quick follow-up snapshots
        const missingOrCached = stocks.some((sym) => {
            const p = data.initialPrices?.[sym];
            return !p || p.fromCache;
        });
        if (missingOrCached) {
            setTimeout(() => fetchPricesSnapshot(), 1500);
            setTimeout(() => fetchPricesSnapshot(), 4500);
        }
    } catch (error) {
        console.error('Error loading watchlist:', error);
    }
}

async function fetchPricesSnapshot() {
    if (lastPricePollInFlight) return;
    lastPricePollInFlight = true;
    try {
        const response = await fetch('/api/prices');
        if (!response.ok) return;
        const data = await response.json();

        if (currentWatchlistVersion !== null && data.watchlistVersion !== currentWatchlistVersion) {
            console.log('Watchlist changed, rebuilding...');
            await loadWatchlist();
            return;
        }

        if (Array.isArray(data.markets)) {
            updateMarketStatusBar(data.markets);
        }
        if (data.prices) {
            applyPriceMap(data.prices);
            applySortToContainer();
        }
    } catch (error) {
        console.error('Error refreshing prices:', error);
    } finally {
        lastPricePollInFlight = false;
    }
}

function extendedHoursLabel(extendedHours) {
    if (!extendedHours?.isExtendedHours) return null;
    if (extendedHours.marketState === 'PRE') return 'Pre';
    if (extendedHours.marketState === 'POST' || extendedHours.marketState === 'POSTPOST') return 'After';
    return 'Ext';
}

function displayStockPrice(symbol, payload) {
    const quote = payload?.['Global Quote'];
    if (!quote) return;

    const cards = document.querySelectorAll(`.stock-card[data-symbol="${escapeSelectorValue(symbol)}"]`);
    if (cards.length === 0) return;

    const price = parseFloat(quote['05. price']);
    const change = parseFloat(quote['09. change']);
    const changePercent = parseFloat(quote['10. change percent']);
    if (!Number.isFinite(price)) return;

    const safeChange = Number.isFinite(change) ? change : 0;
    const safeChangePercent = Number.isFinite(changePercent) ? changePercent : 0;

    const previousPrice = lastPrices[symbol]?.price;
    const priceChanged = Number.isFinite(previousPrice) && price !== previousPrice;
    lastPrices[symbol] = { price, changePercent: safeChangePercent };

    const timestampDate = payload.timestamp ? new Date(payload.timestamp) : null;
    const lastUpdate = timestampDate && Number.isFinite(timestampDate.getTime()) ? timestampDate : new Date();
    const isCached = Boolean(payload.fromCache);
    const extLabel = extendedHoursLabel(payload.extendedHours);
    const companyName = payload.companyName || symbol;
    const fundamentals = payload.fundamentals ?? null;

    cards.forEach((stockCard) => {
        const companyNameElement = stockCard.querySelector('.company-name');
        companyNameElement.textContent = companyName;

        const extBadge = stockCard.querySelector('.extended-hours-badge');
        if (extBadge) {
            if (extLabel) {
                extBadge.textContent = extLabel;
                extBadge.title = extLabel === 'Pre' ? 'Pre-market price' : 'After-hours price';
                extBadge.hidden = false;
            } else {
                extBadge.hidden = true;
                extBadge.textContent = '';
            }
        }

        const priceElement = stockCard.querySelector('.stock-price');
        priceElement.textContent = `$${price.toFixed(2)}`;
        if (priceChanged) {
            priceElement.classList.remove('price-up', 'price-down');
            // Force reflow so consecutive moves in the same direction replay the animation
            void priceElement.offsetWidth;
            if (price > previousPrice) {
                priceElement.classList.add('price-up');
            } else if (price < previousPrice) {
                priceElement.classList.add('price-down');
            }
        }

        const changeInfoElement = stockCard.querySelector('.change-info');
        const arrow = safeChange >= 0 ? '▲' : '▼';
        const changeText = `${safeChange >= 0 ? '+' : ''}${safeChange.toFixed(2)} (${safeChangePercent.toFixed(2)}%)`;
        changeInfoElement.textContent = `${arrow} ${changeText}`;
        changeInfoElement.className = 'change-info ' + (safeChange >= 0 ? 'positive' : 'negative');

        stockCard.classList.remove('card-positive', 'card-negative');
        if (safeChange > 0) stockCard.classList.add('card-positive');
        else if (safeChange < 0) stockCard.classList.add('card-negative');

        const lastUpdatedElement = stockCard.querySelector('.last-updated');
        lastUpdatedElement.textContent = `Updated ${lastUpdate.toLocaleTimeString()}${isCached ? ' (cached)' : ''}`;
        stockCard.classList.toggle('cached', isCached);

        let strip = stockCard.querySelector('.fundamentals-strip');
        if (!strip) {
            strip = document.createElement('div');
            strip.className = 'fundamentals-strip';
            stockCard.appendChild(strip);
        }
        if (fundamentals) {
            const html = buildFundamentalsHTML(fundamentals);
            if (html) {
                strip.innerHTML = html;
                strip.style.display = '';
            } else {
                strip.style.display = 'none';
            }
        } else {
            strip.style.display = 'none';
        }
    });
}

async function showPriceHistory(symbol) {
    try {
        const response = await fetch(`/api/history/${encodeURIComponent(symbol)}`);
        if (!response.ok) {
            showToast('Error loading price history', { iconClass: 'fas fa-triangle-exclamation' });
            return;
        }
        const history = await response.json();

        if (!Array.isArray(history) || history.length === 0) {
            showToast(`No historical data available yet for ${symbol}`);
            return;
        }

        currentHistoryData = history.reverse(); // oldest → newest
        currentHistorySymbol = symbol;

        chartTitle.textContent = `${symbol} Price History`;

        // Reset range buttons to default "3D" (fall back to All if 3D has no points)
        const defaultHours = 72;
        const filtered = filterByHours(currentHistoryData, defaultHours);
        const useAll = filtered.length === 0;
        const activeHoursAttr = useAll ? '' : String(defaultHours);

        document.querySelectorAll('.range-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.hours === activeHoursAttr);
        });

        modal.style.display = 'block';
        renderChart(useAll ? currentHistoryData : filtered);
    } catch (error) {
        console.error('Error fetching price history:', error);
        showToast('Error loading price history', { iconClass: 'fas fa-triangle-exclamation' });
    }
}

function reorderIfNeeded(container, desiredNodes) {
    const currentChildren = [...container.children];
    const unchanged = currentChildren.length === desiredNodes.length
        && currentChildren.every((node, i) => node === desiredNodes[i]);
    if (unchanged) return;
    for (const node of desiredNodes) {
        container.appendChild(node);
    }
}

function applySortToContainer() {
    const container = document.getElementById('stocks-container');
    if (!container) return;
    const cards = [...container.querySelectorAll('.stock-card')];
    const headers = [...container.querySelectorAll('.section-header')];

    if (currentSort !== 'default') {
        headers.forEach(h => { h.style.display = 'none'; });
        cards.sort((a, b) => {
            const symA = a.dataset.symbol, symB = b.dataset.symbol;
            if (currentSort === 'gainers') return (lastPrices[symB]?.changePercent ?? -Infinity) - (lastPrices[symA]?.changePercent ?? -Infinity);
            if (currentSort === 'losers')  return (lastPrices[symA]?.changePercent ?? Infinity) - (lastPrices[symB]?.changePercent ?? Infinity);
            if (currentSort === 'alpha')   return symA.localeCompare(symB);
            if (currentSort === 'bx') {
                const cmp = compareByAbsBx(lastBx[symA], lastBx[symB]);
                return cmp !== 0 ? cmp : symA.localeCompare(symB);
            }
            return 0;
        });
        reorderIfNeeded(container, [...headers, ...cards]);
    } else {
        const headerBySection = new Map(headers.map(h => [h.dataset.sectionIndex, h]));
        headers.forEach(h => { h.style.display = ''; });
        const desired = [];
        sections.forEach((section, i) => {
            const idx = String(i);
            const header = headerBySection.get(idx);
            if (header) desired.push(header);
            const sectionCards = cards.filter(c => c.dataset.sectionIndex === idx);
            // Restore declared order from section.stocks
            const orderMap = new Map((section.stocks || []).map((sym, pos) => [sym, pos]));
            sectionCards.sort((a, b) => (orderMap.get(a.dataset.symbol) ?? 0) - (orderMap.get(b.dataset.symbol) ?? 0));
            desired.push(...sectionCards);
        });
        reorderIfNeeded(container, desired);
    }
    applyIvrFilter();
}

function displayBxTrender(symbol, payload) {
    const cards = document.querySelectorAll(`.stock-card[data-symbol="${escapeSelectorValue(symbol)}"]`);
    if (cards.length === 0) return;

    lastBx[symbol] = payload || null;

    cards.forEach((stockCard) => {
        const row = stockCard.querySelector('.bx-trender');
        if (!row) return;

        if (!payload || payload.bxShort == null || !Number.isFinite(payload.bxShort)) {
            row.hidden = true;
            return;
        }

        const tagEl = row.querySelector('.bx-tag');
        const stripEl = row.querySelector('.bx-strip');
        const plotEl = row.querySelector('.bx-strip-plot');
        const axisEl = row.querySelector('.bx-axis');

        const history = Array.isArray(payload.history) ? payload.history : [];
        const lastBar = history.length ? history[history.length - 1] : { value: payload.bxShort };
        tagEl.textContent = formatBxValue(payload.bxShort);
        tagEl.style.backgroundColor = BX_STRIP_COLORS[bxBarColorKey(lastBar)];

        const geom = bxStripGeometry(history);
        if (geom) {
            plotEl.innerHTML = renderBxStripSvg(geom);
            axisEl.replaceChildren(...geom.ticks.map(t => {
                const el = document.createElement('span');
                el.textContent = t.label;
                el.style.top = `${(t.y / geom.height) * 100}%`;
                return el;
            }));
            stripEl.hidden = false;
        } else {
            plotEl.innerHTML = '';
            axisEl.replaceChildren();
            stripEl.hidden = true;
        }

        row.hidden = false;
    });
}

function displayEarnings(symbol, payload) {
    const cards = document.querySelectorAll(`.stock-card[data-symbol="${escapeSelectorValue(symbol)}"]`);
    if (cards.length === 0) return;

    const chipText = formatEarningsChip(payload);
    cards.forEach((stockCard) => {
        const badge = stockCard.querySelector('.earnings-badge');
        if (!badge) return;
        if (!chipText) {
            badge.hidden = true;
            badge.textContent = '';
            badge.removeAttribute('title');
            return;
        }
        badge.textContent = chipText;
        badge.title = payload.date
            ? (payload.isEstimate ? `Next earnings (est.) ${payload.date}` : `Next earnings ${payload.date}`)
            : 'Next earnings';
        badge.hidden = false;
    });
}

async function fetchEarnings() {
    try {
        const response = await fetch('/api/earnings');
        if (!response.ok) return;
        const data = await response.json();
        const bySymbol = data.bySymbol || {};
        for (const symbol of Object.keys(bySymbol)) {
            displayEarnings(symbol, bySymbol[symbol]);
        }
    } catch (error) {
        console.error('Error fetching earnings:', error);
    }
}

function displayIvr(symbol, payload) {
    const cards = document.querySelectorAll(`.stock-card[data-symbol="${escapeSelectorValue(symbol)}"]`);
    if (cards.length === 0) return;

    const entry = payload?.available === true ? payload.bySymbol?.[symbol] : null;
    lastIvr[symbol] = Number.isFinite(entry?.ivr) ? entry.ivr : null;
    const view = formatIvrRow(payload, symbol);

    cards.forEach((stockCard) => {
        const row = stockCard.querySelector('.ivr-row');
        if (!row) return;
        if (!view) {
            row.hidden = true;
            row.removeAttribute('title');
            return;
        }
        row.querySelector('.ivr-value').textContent = view.ivrText;
        const ivEl = row.querySelector('.ivr-iv');
        ivEl.textContent = view.ivText || '';
        ivEl.hidden = !view.ivText;
        const fill = row.querySelector('.ivr-fill');
        fill.style.width = `${view.gaugePct}%`;
        fill.style.background = view.color;
        const tick = row.querySelector('.ivr-tick');
        tick.style.left = `calc(${view.gaugePct}% - 1px)`;
        tick.style.background = view.color;
        row.classList.toggle('ivr-stale', view.stale);
        row.title = view.title;
        row.hidden = false;
    });
}

async function fetchIvr() {
    try {
        const response = await fetch('/api/ivr');
        if (!response.ok) return;
        const payload = await response.json();
        ivrAvailable = payload?.available === true;
        const symbols = new Set(
            [...document.querySelectorAll('.stock-card[data-symbol]')].map(c => c.getAttribute('data-symbol'))
        );
        symbols.forEach((sym) => displayIvr(sym, payload));
        applyIvrFilter();
    } catch (error) {
        console.error('Error fetching IVR:', error);
    }
}

async function fetchBxTrender() {
    try {
        const response = await fetch('/api/bx-trender');
        if (!response.ok) return;
        const data = await response.json();
        const bySymbol = data.bySymbol || {};
        for (const symbol of Object.keys(bySymbol)) {
            displayBxTrender(symbol, bySymbol[symbol]);
        }
        applySortToContainer();
    } catch (error) {
        console.error('Error fetching BX Trender:', error);
    }
}

function buildMarketPillElement({ displayName, marketState }) {
    const stateMap = {
        REGULAR:  { label: 'Open',   cls: 'pill-open' },
        PRE:      { label: 'Pre',    cls: 'pill-extended' },
        POST:     { label: 'After',  cls: 'pill-extended' },
        PREPRE:   { label: 'Closed', cls: 'pill-closed' },
        POSTPOST: { label: 'Closed', cls: 'pill-closed' },
    };
    const s = stateMap[marketState] ?? { label: 'Closed', cls: 'pill-closed' };

    const pill = document.createElement('span');
    pill.className = `market-pill ${s.cls}`;

    const dot = document.createElement('span');
    dot.className = 'status-dot';

    const nameText = document.createTextNode(displayName || '');

    const status = document.createElement('span');
    status.className = 'pill-status';
    status.textContent = s.label;

    pill.append(dot, nameText, status);
    return pill;
}

function updateMarketStatusBar(markets) {
    const bar = document.getElementById('market-status-bar');
    if (!bar) return;
    if (!markets || markets.length === 0) {
        bar.style.display = 'none';
        return;
    }
    bar.style.display = '';
    bar.className = 'market-status-bar';
    bar.replaceChildren(...markets.map(buildMarketPillElement));
}

async function loadVersion() {
    try {
        const response = await fetch('/api/version');
        if (!response.ok) return;
        const data = await response.json();
        const el = document.getElementById('version-info');
        if (el && data.commitHash) {
            const date = new Date(data.buildTimestamp);
            const formatted = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
            el.textContent = `v${data.commitHash} \u00b7 ${formatted}`;
            initialCommitHash = data.commitHash;
        }
    } catch (error) {
        console.error('Error loading version:', error);
    }
}

async function checkForUpdates() {
    if (!initialCommitHash || updateToastShown) return;
    try {
        const response = await fetch('/api/version');
        if (!response.ok) return;
        const data = await response.json();
        if (data.commitHash && data.commitHash !== initialCommitHash) {
            showUpdateToast();
        }
    } catch {
        // Server may be mid-restart; will check again next interval
    }
}

function showUpdateToast() {
    if (updateToastShown) return;
    updateToastShown = true;
    showToast('New version deployed — refreshing...', { sticky: true, iconClass: 'fas fa-arrows-rotate' });
    setTimeout(() => window.location.reload(), 4000);
}

function refreshMetadata() {
    lastMetaRefreshAt = Date.now();
    checkForUpdates();
    fetchBxTrender();
    fetchEarnings();
    fetchIvr();
}

// Initial load
initializeDarkMode();
loadWatchlist();
loadVersion();

// Smooth price updates from server memory (skips work when tab is backgrounded)
setInterval(() => {
    if (document.hidden) return;
    fetchPricesSnapshot();
}, PRICE_POLL_INTERVAL);

// Slower metadata & deploy check
setInterval(() => {
    if (document.hidden) return;
    refreshMetadata();
}, META_POLL_INTERVAL);

// Immediately refresh when returning to the tab
document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    fetchPricesSnapshot();
    if (Date.now() - lastMetaRefreshAt >= META_POLL_INTERVAL) {
        refreshMetadata();
    }
});
