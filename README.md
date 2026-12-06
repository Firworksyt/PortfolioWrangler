# PortfolioWrangler

A self-hosted, realish-time stock dashboard that displays current prices including pre-market, and after-hours data for your watchlist. Built with Node.js and vanilla JavaScript.

[![CI](https://github.com/Firworksyt/PortfolioWrangler/actions/workflows/ci.yml/badge.svg)](https://github.com/Firworksyt/PortfolioWrangler/actions/workflows/ci.yml)
[![Security Scan](https://github.com/Firworksyt/PortfolioWrangler/actions/workflows/security.yml/badge.svg)](https://github.com/Firworksyt/PortfolioWrangler/actions/workflows/security.yml)
[![Docker Image](https://github.com/Firworksyt/PortfolioWrangler/actions/workflows/docker.yml/badge.svg)](https://github.com/Firworksyt/PortfolioWrangler/actions/workflows/docker.yml)

## Features

- 📈 Real-time stock price updates
- 🌙 Pre-market and after-hours trading data
- 📊 Interactive price charts
- 📝 Configurable watchlist with optional named sections via YAML
- 💾 Historical price tracking
- 🎨 Clean, responsive UI with price change animations
- 📈 BX Trender (short) on each watchlist card: value plus away/toward/flat chip vs prior day (hidden when history is insufficient)
- 📅 Next earnings badge on each watchlist card (Yahoo calendarEvents; hidden when unknown)
- 🔢 Sort watchlist by `|BX|` (high→low; nulls last)

## Quick Start

1. Clone the repository:
```bash
git clone https://github.com/Firworksyt/PortfolioWrangler.git
cd PortfolioWrangler
```

2. Install dependencies (and build the native SQLite binding — `.npmrc` sets `ignore-scripts=true` for safety):
```bash
npm install
npm rebuild sqlite3 --ignore-scripts=false
```

3. Set up your configuration:
```bash
cp example.config.yaml config.yaml
# Edit config.yaml with your preferred stocks and settings
```

4. Start the server:
```bash
npm start
```

5. Open your browser to `http://localhost:3000` (or your configured port)

## Docker Deployment

PortfolioWrangler is available as a Docker container, published automatically with each change to the master branch.

### Using Pre-built Images

Pull and run the latest image from GitHub Container Registry:

```bash
# Pull the latest image
docker pull ghcr.io/firworksyt/portfoliowrangler:latest

# Create a config.yaml file (or copy example.config.yaml)
cp example.config.yaml config.yaml

# Run the container
docker run -d \
  -p 3000:3000 \
  -v $(pwd)/config.yaml:/app/config.yaml \
  -v $(pwd)/data:/app/data \
  --name portfoliowrangler \
  ghcr.io/firworksyt/portfoliowrangler:latest
```

The container will be available at `http://localhost:3000`

### Using Docker Compose

The easiest way to run PortfolioWrangler with Docker:

```bash
# Clone the repository (to get docker-compose.yml)
git clone https://github.com/Firworksyt/PortfolioWrangler.git
cd PortfolioWrangler

# Create your configuration
cp example.config.yaml config.yaml
# Edit config.yaml with your preferred stocks

# Start the service
docker-compose up -d

# View logs
docker-compose logs -f

# Stop the service
docker-compose down
```

### Building Locally

If you prefer to build the Docker image yourself:

```bash
# Build the image
docker build -t portfoliowrangler .

# Run the container
docker run -d \
  -p 3000:3000 \
  -v $(pwd)/config.yaml:/app/config.yaml \
  -v $(pwd)/data:/app/data \
  --name portfoliowrangler \
  portfoliowrangler
```

### Volume Mounts

The Docker container uses the following volume mounts:

- `/app/config.yaml` - Your watchlist configuration file
- `/app/data` - SQLite database directory for persistent historical data
- `.env` (optional) - Loaded by Docker Compose via `env_file` (not mounted into `/app`)

## Configuration

Copy `example.config.yaml` to `config.yaml` and customize it:
```yaml
# Server configuration
server:
  port: 3000  # Change this if you want to use a different port

# Stock watchlist with named sections
sections:
  - name: Semiconductors
    stocks:
      - SKYT
      - NVDA

  - name: ETFs
    stocks:
      - SPY
```

Section headers appear above each group on the dashboard. When sorting by Gainers, Losers, A–Z, or `|BX|`, headers are hidden and all cards are sorted globally; switching back to Default restores the sectioned layout. `|BX|` sorts by absolute BX high→low (null/insufficient BX sinks to the bottom).

> **Backward compatibility:** The legacy `watchlist` key (a flat list of symbols) is still supported — no section headers will be rendered, and existing configs work without any changes.

### tastytrade market data (optional)

The app includes a read-only tastytrade client (`lib/tastytrade/`) for market data such as IV Rank. It uses OAuth only: a client id, a client secret and a refresh token. The refresh token is exchanged for short-lived access tokens, which are kept in memory. Only allowlisted market-data endpoints can be called; order, account, balance and position endpoints are rejected before any request is made.

Create `.env` next to `docker-compose.yml` from the template:

```bash
cp .env.example .env
```

```bash
TASTYTRADE_CLIENT_ID=your-client-id
TASTYTRADE_CLIENT_SECRET=your-client-secret
TASTYTRADE_REFRESH_TOKEN=your-refresh-token
```

`.env` is gitignored and excluded from the Docker image; Docker Compose passes it to the app at runtime. Restart the app after changing it. If any of the three values is missing, the app starts normally without tastytrade data and logs `tastytrade not configured`.

## Technical Stack

- Frontend: Vanilla JavaScript, Chart.js
- Backend: Node.js, Express
- Database: SQLite
- Data Provider: Yahoo Finance API

## Development

The project uses a simple architecture:
- `server.js`: Express server and API endpoints
- `app.js`: Frontend JavaScript
- `db.js`: Database operations
- `styles.css`: UI styling
- `config.yaml`: Watchlist configuration

## Planned Updates

- Cleanup structure to make it more maintainable
