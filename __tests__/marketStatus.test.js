import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { fetch } from 'undici';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(__dirname, '..');
const mockQuotes = JSON.stringify({
    'BTC-USD': {
        symbol: 'BTC-USD',
        regularMarketPrice: 65000,
        regularMarketPreviousClose: 63000,
        regularMarketChange: 2000,
        regularMarketChangePercent: 3.175,
        marketState: 'REGULAR',
        exchange: 'CCC',
        fullExchangeName: 'CCC',
    },
    SPY: {
        symbol: 'SPY',
        regularMarketPrice: 450,
        regularMarketPreviousClose: 448,
        regularMarketChange: 2,
        regularMarketChangePercent: 0.446,
        marketState: 'REGULAR',
        exchange: 'NYQ',
        fullExchangeName: 'New York Stock Exchange',
    }
});

describe('Market Status Endpoint', () => {
    let serverProc = null;
    let serverPort = null;
    let tempConfigPath = null;
    let tempDbPath = null;

    beforeAll(async () => {
        tempConfigPath = path.join(os.tmpdir(), `market-status-test-config-${process.pid}.yaml`);
        tempDbPath = path.join(os.tmpdir(), `market-status-test-db-${process.pid}.db`);
        fs.writeFileSync(tempConfigPath, [
            'crypto:',
            '  - BTC',
            'sections:',
            '  - name: Test',
            '    stocks:',
            '      - SPY',
        ].join('\n'), 'utf8');

        serverPort = 31000 + Math.floor(Math.random() * 10000);

        await new Promise((resolve, reject) => {
            serverProc = spawn('node', ['server.js'], {
                cwd: projectRoot,
                env: {
                    ...process.env,
                    PORT: String(serverPort),
                    CONFIG_PATH: tempConfigPath,
                    DB_PATH: tempDbPath,
                    YAHOO_FINANCE_MOCK_DATA: mockQuotes,
                },
                stdio: ['pipe', 'pipe', 'pipe']
            });

            const timeout = setTimeout(() => {
                reject(new Error('Server did not start within 10s'));
            }, 10000);

            serverProc.stdout.on('data', (data) => {
                if (data.toString().includes('Server running on')) {
                    clearTimeout(timeout);
                    resolve();
                }
            });

            serverProc.on('exit', (code) => {
                clearTimeout(timeout);
                reject(new Error(`Server exited early with code ${code}`));
            });
        });
    }, 15000);

    afterAll(() => {
        if (serverProc && !serverProc.killed) {
            serverProc.kill();
        }
        if (tempConfigPath && fs.existsSync(tempConfigPath)) {
            fs.unlinkSync(tempConfigPath);
        }
        for (const suffix of ['', '-wal', '-shm']) {
            if (tempDbPath && fs.existsSync(tempDbPath + suffix)) {
                fs.unlinkSync(tempDbPath + suffix);
            }
        }
    });

    it('should respond to GET /api/market-status', async () => {
        const res = await fetch(`http://localhost:${serverPort}/api/market-status`);
        expect(res.status).toBe(200);
    });

    it('should return JSON with markets array and asOf fields', async () => {
        const res = await fetch(`http://localhost:${serverPort}/api/market-status`);
        const data = await res.json();

        expect(data).toHaveProperty('markets');
        expect(data).toHaveProperty('asOf');
        expect(Array.isArray(data.markets)).toBe(true);
    });

    it('should return asOf as a valid ISO date string', async () => {
        const res = await fetch(`http://localhost:${serverPort}/api/market-status`);
        const data = await res.json();

        expect(() => new Date(data.asOf)).not.toThrow();
        expect(new Date(data.asOf).toISOString()).toBe(data.asOf);
    });

    it('each market entry should have displayName and marketState', async () => {
        // Poll until at least one market entry appears (30s timeout)
        let markets = [];
        const deadline = Date.now() + 30000;
        while (markets.length === 0 && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 1000));
            const res = await fetch(`http://localhost:${serverPort}/api/market-status`);
            ({ markets } = await res.json());
        }

        expect(markets.length).toBeGreaterThan(0);
        for (const m of markets) {
            expect(typeof m.displayName).toBe('string');
            expect(typeof m.marketState).toBe('string');
            const validStates = ['REGULAR', 'PRE', 'POST', 'CLOSED', 'PREPRE', 'POSTPOST'];
            expect(validStates).toContain(m.marketState);
        }
    }, 35000);

    it('serves /api/prices snapshot with enriched quotes and markets', async () => {
        const res = await fetch(`http://localhost:${serverPort}/api/prices`);
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.prices.SPY['Global Quote']['05. price']).toBe('450');
        expect(data.prices['BTC-USD']['Global Quote']['05. price']).toBe('65000');
        expect(Array.isArray(data.markets)).toBe(true);
        expect(typeof data.watchlistVersion).toBe('number');
    });

    it('blocks access to server files, config.yaml, and database while serving allowed browser assets', async () => {
        for (const forbidden of ['/config.yaml', '/server.js', '/db.js', '/package.json', '/data/stocks.db', '/lib/tastytrade/config.js']) {
            const res = await fetch(`http://localhost:${serverPort}${forbidden}`);
            expect(res.status).toBe(404);
        }
        for (const allowed of ['/', '/app.js', '/styles.css', '/lib/formatters.js']) {
            const res = await fetch(`http://localhost:${serverPort}${allowed}`);
            expect(res.status).toBe(200);
        }
    });

    it('rejects invalid symbols with 400', async () => {
        const res = await fetch(`http://localhost:${serverPort}/api/stock/BAD%20SYM!`);
        expect(res.status).toBe(400);
    });
});
