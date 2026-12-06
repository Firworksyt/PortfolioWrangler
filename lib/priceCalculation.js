/**
 * Price calculation and formatting logic extracted from server.js
 * for testability and reuse.
 */

function finiteOrNull(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * Calculate final price values from a Yahoo Finance quote.
 * Handles regular market, pre-market, and post-market scenarios using marketState
 * so stale pre/post-market fields on Yahoo quotes never override active sessions.
 *
 * @param {Object} quote - Yahoo Finance quote object
 * @returns {Object} Calculated price data
 */
export function calculatePriceFromQuote(quote = {}) {
    const regularPrice = finiteOrNull(quote.regularMarketPrice);
    const previousClose = finiteOrNull(quote.regularMarketPreviousClose);
    const regularChange = finiteOrNull(quote.regularMarketChange)
        ?? (regularPrice !== null && previousClose !== null ? regularPrice - previousClose : 0);
    const regularChangePercent = finiteOrNull(quote.regularMarketChangePercent)
        ?? (previousClose ? (regularChange / previousClose) * 100 : 0);

    const marketState = quote.marketState ?? null;
    const prePrice = finiteOrNull(quote.preMarketPrice);
    const postPrice = finiteOrNull(quote.postMarketPrice);

    // Only apply extended-hours prices when marketState matches that session
    // (or when marketState is omitted in synthetic quotes).
    const isPreMarket = prePrice !== null && (marketState === 'PRE' || (marketState === null && postPrice === null));
    const isPostMarket = !isPreMarket && postPrice !== null
        && (marketState === 'POST' || marketState === 'POSTPOST' || marketState === null);

    let extendedPrice = null;
    let extendedChange = null;
    let finalPrice = regularPrice ?? 0;
    let finalChange = regularChange;
    let finalChangePercent = regularChangePercent;

    if (isPreMarket) {
        // In PRE, regularMarketPrice is the prior session's close and preMarketChange
        // is already measured from that close. Do not add yesterday's regularChange.
        extendedPrice = prePrice;
        extendedChange = finiteOrNull(quote.preMarketChange)
            ?? (regularPrice !== null ? prePrice - regularPrice : 0);
        finalPrice = prePrice;
        finalChange = extendedChange;
        finalChangePercent = finiteOrNull(quote.preMarketChangePercent)
            ?? (regularPrice ? (finalChange / regularPrice) * 100 : 0);
    } else if (isPostMarket) {
        // In POST/POSTPOST, postMarketChange is measured from today's regular close;
        // combining with regularChange gives total change from previous close.
        extendedPrice = postPrice;
        extendedChange = finiteOrNull(quote.postMarketChange)
            ?? (regularPrice !== null ? postPrice - regularPrice : 0);
        finalPrice = postPrice;
        finalChange = extendedChange + regularChange;
        finalChangePercent = previousClose
            ? (finalChange / previousClose) * 100
            : (finiteOrNull(quote.postMarketChangePercent) ?? regularChangePercent);
    }

    return {
        finalPrice,
        finalChange,
        finalChangePercent,
        regularMarketPrice: regularPrice,
        regularMarketChange: regularChange,
        regularMarketChangePercent: regularChangePercent,
        isExtendedHours: isPreMarket || isPostMarket,
        extendedHoursPrice: extendedPrice,
        extendedHoursChange: extendedChange,
        marketState: quote.marketState
    };
}

/**
 * Format a Yahoo Finance quote into the API response format.
 *
 * @param {Object} quote - Yahoo Finance quote object
 * @param {{ timestamp?: string }} [opts]
 * @returns {Object} Formatted API response
 */
export function formatApiResponse(quote, { timestamp = new Date().toISOString() } = {}) {
    const priceData = calculatePriceFromQuote(quote);

    return {
        'Global Quote': {
            '05. price': priceData.finalPrice.toString(),
            '09. change': priceData.finalChange.toString(),
            '10. change percent': priceData.finalChangePercent.toFixed(2) + '%'
        },
        extendedHours: {
            isExtendedHours: priceData.isExtendedHours,
            price: priceData.extendedHoursPrice,
            change: priceData.extendedHoursChange,
            marketState: priceData.marketState
        },
        companyName: quote.longName || quote.shortName || quote.symbol,
        fundamentals: {
            marketCap: quote.marketCap ?? null,
            fiftyTwoWeekHigh: quote.fiftyTwoWeekHigh ?? null,
            fiftyTwoWeekLow: quote.fiftyTwoWeekLow ?? null,
            trailingPE: quote.trailingPE ?? null,
            forwardPE: quote.forwardPE ?? null,
            regularMarketVolume: quote.regularMarketVolume ?? null,
            averageVolume: quote.averageVolume ?? null,
        },
        timestamp,
        fromCache: false,
    };
}

/**
 * Format cached price data into the API response format.
 * Used when live data fetch fails or before the first live fetch completes.
 *
 * @param {string} symbol - Stock symbol
 * @param {Object} cachedData - Cached price data
 * @returns {Object} Formatted API response
 */
export function formatCachedResponse(symbol, cachedData = {}) {
    const price = finiteOrNull(cachedData.price) ?? 0;
    const change = finiteOrNull(cachedData.change) ?? 0;
    const changePercent = finiteOrNull(cachedData.changePercent) ?? 0;

    return {
        'Global Quote': {
            '05. price': price.toString(),
            '09. change': change.toString(),
            '10. change percent': changePercent.toFixed(2) + '%'
        },
        extendedHours: cachedData.extendedHours ?? {
            isExtendedHours: Boolean(cachedData.isExtendedHours),
            price: cachedData.extendedHoursPrice ?? null,
            change: cachedData.extendedHoursChange ?? null,
            marketState: cachedData.marketState ?? 'CLOSED'
        },
        companyName: cachedData.companyName || symbol,
        fundamentals: cachedData.fundamentals ?? null,
        timestamp: cachedData.timestamp ?? null,
        fromCache: true
    };
}

/**
 * Parse YAML config and extract settings.
 *
 * @param {Object} config - Parsed YAML config object
 * @param {Object} env - Environment variables (process.env)
 * @returns {Object} Extracted settings
 */
export function extractConfigSettings(config, env = {}) {
    return {
        watchlist: config?.watchlist || [],
        port: env.PORT || config?.server?.port || 3000
    };
}
