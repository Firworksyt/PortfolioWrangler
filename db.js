import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

// Recreate __dirname equivalent for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Database initialization
export async function initializeDatabase(dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'stocks.db')) {
    const dir = path.dirname(dbPath);
    if (dbPath !== ':memory:' && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }

    const db = await open({
        filename: dbPath,
        driver: sqlite3.Database
    });

    await db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;
    `);

    // Create tables if they don't exist.
    // PRIMARY KEY (symbol, timestamp) already provides the covering index.
    await db.exec(`
        CREATE TABLE IF NOT EXISTS price_history (
            symbol TEXT,
            timestamp DATETIME,
            price REAL,
            change REAL,
            change_percent REAL,
            PRIMARY KEY (symbol, timestamp)
        );

        DROP INDEX IF EXISTS idx_symbol_timestamp;
    `);

    // Migration: add market_state column to databases created before it existed
    const columns = await db.all(`PRAGMA table_info(price_history)`);
    if (!columns.some(c => c.name === 'market_state')) {
        await db.exec(`ALTER TABLE price_history ADD COLUMN market_state TEXT`);
    }

    return db;
}

// Add price data to history
export async function addPriceHistory(db, symbol, price, change, changePercent, marketState = null) {
    const timestamp = new Date().toISOString();
    await db.run(
        `INSERT OR REPLACE INTO price_history (symbol, timestamp, price, change, change_percent, market_state)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [symbol, timestamp, price, change, changePercent, marketState]
    );
}

// Get price history for a symbol
export async function getPriceHistory(db, symbol, limit = 5000) {
    return await db.all(
        `SELECT * FROM price_history 
         WHERE symbol = ? 
         ORDER BY timestamp DESC 
         LIMIT ?`,
        [symbol, limit]
    );
}

// Get the latest price for a symbol
export async function getLatestPrice(db, symbol) {
    return await db.get(
        `SELECT * FROM price_history 
         WHERE symbol = ? 
         ORDER BY timestamp DESC 
         LIMIT 1`,
        [symbol]
    );
}

// Prune price history older than retentionDays to keep SQLite size bounded
export async function pruneOldPriceHistory(db, retentionDays = 30) {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const result = await db.run(
        `DELETE FROM price_history WHERE timestamp < ?`,
        [cutoff]
    );
    return result?.changes ?? 0;
}