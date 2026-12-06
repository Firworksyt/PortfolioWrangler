import { load } from 'js-yaml';
import fs from 'fs';

/**
 * Parse a YAML config file and return the parsed config object.
 *
 * @param {string} configPath - Absolute path to the YAML config file
 * @returns {Object} Parsed config object
 * @throws {Error} On file-not-found or YAML parse errors
 */
export function parseConfigFile(configPath) {
    const configFile = fs.readFileSync(configPath, 'utf8');
    const trimmedConfig = configFile.trim();
    const config = trimmedConfig ? load(trimmedConfig) : {};

    let sections;
    if (Array.isArray(config?.sections)) {
        sections = config.sections
            .filter(s => s && typeof s === 'object')
            .map(s => ({
                name: s.name ?? null,
                stocks: Array.isArray(s.stocks)
                    ? s.stocks.filter(sym => typeof sym === 'string' && sym.trim().length > 0).map(sym => sym.trim())
                    : []
            }));
    } else {
        // Legacy format — single unnamed section
        const rawWatchlist = Array.isArray(config?.watchlist) ? config.watchlist : [];
        sections = [{
            name: null,
            stocks: rawWatchlist.filter(sym => typeof sym === 'string' && sym.trim().length > 0).map(sym => sym.trim())
        }];
    }

    const rawCrypto = Array.isArray(config?.crypto) ? config.crypto : [];
    const cryptoSymbols = [...new Set(
        rawCrypto
            .filter(s => typeof s === 'string' && s.trim().length > 0)
            .map(s => s.trim().toUpperCase())
    )];
    const cryptoTickers = cryptoSymbols.map(s => `${s}-USD`);

    const watchlist = [...new Set([...cryptoTickers, ...sections.flatMap(s => s.stocks)])];
    return { sections, watchlist, config, cryptoSymbols, cryptoTickers };
}

/**
 * Compute a stable signature for layout/order changes (section names, order, crypto list).
 */
export function configLayoutSignature({ sections = [], cryptoSymbols = [] } = {}) {
    return JSON.stringify({ sections, cryptoSymbols });
}

/**
 * Compare two watchlist arrays and return the diff.
 *
 * @param {string[]} oldList - Previous watchlist
 * @param {string[]} newList - New watchlist
 * @returns {{ added: string[], removed: string[], changed: boolean }}
 */
export function diffWatchlist(oldList, newList) {
    const oldSet = new Set(oldList);
    const newSet = new Set(newList);

    const added = newList.filter(s => !oldSet.has(s));
    const removed = oldList.filter(s => !newSet.has(s));

    return {
        added,
        removed,
        changed: added.length > 0 || removed.length > 0
    };
}
