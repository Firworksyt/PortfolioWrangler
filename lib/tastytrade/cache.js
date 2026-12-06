/**
 * Response cache keyed by endpoint name + params key. Entries are kept after
 * they expire so callers can fall back to the last good value. Bounded with
 * simple FIFO/LRU eviction to prevent unbounded memory growth.
 */
export function createCache({ maxEntries = 500 } = {}) {
    const store = new Map();
    const k = (endpoint, key) => `${endpoint}:${key}`;
    return {
        /** @returns {{ fetchedAt: number, value: any } | undefined} */
        get: (endpoint, key) => store.get(k(endpoint, key)),
        set: (endpoint, key, value, fetchedAt) => {
            const fullKey = k(endpoint, key);
            if (store.has(fullKey)) store.delete(fullKey);
            store.set(fullKey, { fetchedAt, value });
            while (store.size > maxEntries) {
                const oldest = store.keys().next().value;
                store.delete(oldest);
            }
        },
        isFresh: (entry, ttlMs, nowMs) => Boolean(entry) && nowMs - entry.fetchedAt < ttlMs,
        clear: () => store.clear(),
        size: () => store.size,
    };
}
