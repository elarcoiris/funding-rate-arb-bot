# funding-rate-arb-bot

Delta-neutral funding rate arbitrage bot using Binance Spot + USDM Perpetual Futures.

---

## How it works

Binance perpetual futures contracts have a funding mechanism that keeps their price anchored to the spot price. Every 8 hours, one side pays the other:

- **Positive rate** — longs pay shorts. You go **long spot + short futures**. Price exposure cancels out. You collect the payment.
- **Negative rate** — shorts pay longs. You go **short spot + long futures**. Same principle, opposite direction.

Because the spot and futures positions offset each other, the strategy is **delta-neutral** — you have no directional exposure to price movements. Your only income is the funding payment.

```
Example (positive rate):

  Rate:        0.01% per 8h  =  ~10.95% APR
  Position:    $500 long BTC spot + $500 short BTC futures
  Income:      $500 * 0.01% = $0.05 per 8h = $0.15/day = ~$54.75/year
  Round-trip:  $500 * 0.20% = $1.00 total fees (open + close)
  Break-even:  ~7 hours of funding to recover fees
```

---

## P&L breakdown

Each closed position has three components:

| Component | Description |
|---|---|
| **Funding income** | Collected every 8h while position is open. The primary yield. |
| **Basis P&L** | Difference between spot/futures prices at open vs close. Usually small but can be positive or negative. |
| **Trading fees** | ~0.20% round-trip (spot maker 0.08% × 2 + futures maker 0.02% × 2). |

**Net P&L = funding collected + spot basis + futures basis − fees**

---

## Risks

**Basis risk** — Spot and futures prices can diverge temporarily (the "basis"). In normal markets this is small, but during high volatility the basis can widen, creating unrealised losses while the position is open.

**Rate risk** — Funding rates are not fixed. The rate can drop to zero or flip sign between 8h periods, meaning a position that looked attractive when opened may stop earning before fees are recovered.

**Liquidation risk** — The futures short leg uses margin. At `FUTURES_LEVERAGE=1` the liquidation price is very far away, but higher leverage increases liquidation risk. Recommended: keep leverage at 1.

**Execution risk** — Both legs are placed as market orders simultaneously. If one leg fills at a significantly different price than the other, the position may not be perfectly delta-neutral at open.

**Counterparty risk** — Funds are held on Binance. This is exchange risk, not smart-contract risk.

---

## Requirements

- **Binance.com account** — Binance.US does **not** support USDM perpetual futures. This bot requires `binance.com`.
- **Futures enabled** — Enable USDM Futures on your account before running.
- **Sufficient balance** — You need USDT in both your Spot wallet (for the long leg) and your Futures wallet (for the short leg margin).
- **Node.js 18+**

---

## Quickstart

### 1. Install

```bash
npm install
```

### 2. Create API keys

1. Go to [https://www.binance.com/en/my/settings/api-management](https://www.binance.com/en/my/settings/api-management)
2. Create a key with these permissions:
   - Enable Reading
   - Enable Spot & Margin Trading
   - Enable Futures
3. Restrict the key to your IP address for security

### 3. Configure

```bash
cp .env.example .env
# Open .env and fill in your API keys
```

### 4. Test connectivity

```bash
npm test
```

Checks public endpoints, prints a live funding rate snapshot for all configured coins, shows the spot/futures basis, and (if keys are set) verifies your balances.

### 5. Dry run

```bash
npm run dry-run
```

Scans funding rates every 30 seconds, logs every opportunity that crosses your threshold, and shows what positions would have been opened — without placing any real orders.

### 6. Live trading

```bash
# Set DRY_RUN=false in .env first
npm start
```

---

## Configuration

All settings are in `.env`. Copy `.env.example` to get started.

| Variable | Default | Description |
|---|---|---|
| `BINANCE_API_KEY` | — | Binance API key |
| `BINANCE_API_SECRET` | — | Binance API secret |
| `DRY_RUN` | `true` | `false` to place real orders |
| `SYMBOLS` | `BTC,ETH,SOL,...` | Coins to monitor (no USDT suffix) |
| `MIN_FUNDING_RATE_APR` | `10` | Minimum annualised rate to open (% APR) |
| `CLOSE_THRESHOLD_APR` | `2` | Close when rate drops below this (% APR) |
| `POSITION_SIZE_USDT` | `500` | USD per leg (total deployed = 2x this) |
| `MAX_POSITIONS` | `3` | Maximum concurrent open positions |
| `FUTURES_LEVERAGE` | `1` | Futures short leg leverage (1 = no leverage) |
| `POLL_INTERVAL_MS` | `30000` | How often to check rates (ms) |
| `MIN_HOLD_MS` | `28800000` | Minimum hold before closing (default: 8h) |

### Recommended settings for first run

```bash
DRY_RUN=true              # always start in dry-run
FUTURES_LEVERAGE=1        # no leverage until comfortable
MIN_FUNDING_RATE_APR=10   # only trade rates above 10% APR
POSITION_SIZE_USDT=100    # start small
MAX_POSITIONS=1           # one position at a time to start
MIN_HOLD_MS=28800000      # hold at least one full funding period (8h)
```

---

## Fee breakeven reference

| Leg | Fee (maker) |
|---|---|
| Spot open | 0.08% |
| Spot close | 0.08% |
| Futures open | 0.02% |
| Futures close | 0.02% |
| **Total round-trip** | **0.20%** |

At `POSITION_SIZE_USDT=500`, round-trip fees cost **$1.00**.

At a funding rate of 0.01% per 8h, a $500 position earns $0.05 per period. Break-even is reached after **20 funding periods (~7 days)**. At 0.05% per 8h it takes only **4 periods (~32 hours)**.

A position is only opened when the daily funding (rate × 3) exceeds the round-trip fee cost, ensuring at minimum a same-day payback period.

---

## Architecture

```
src/
  types.ts           Shared interfaces: FundingRate, Position, BotStats, BotConfig
  binance.ts         Spot + USDM Futures REST client, annualise() helper
  engine.ts          Position lifecycle: isViable(), shouldClose(), openPosition(),
                     closePosition(), scan(), P&L calculation
  index.ts           Entry point: config, event handlers, rate table, stats ticker
  test-connection.ts Pre-flight: rates snapshot, basis check, balance verification
tests/
  mocks.ts           MockBinanceClient, makeFundingRate(), makeSpotOrder()
  engine.test.ts     37 tests covering all engine logic
```

---

## Terminal output

```
[20:00:01] SCAN  Scanning 10 symbols every 30s...

  Coin     8h Rate      APR            Next funding     Status
  ------------------------------------------------------------
  SOL      0.0500%      54.75% APR     20:00:00         VIABLE
  BTC      0.0100%      10.95% APR     20:00:00         VIABLE
  ETH      0.0080%       8.76% APR     20:00:00         -
  BNB      0.0010%       1.10% APR     20:00:00         -

[20:00:01] OPP   SOL | 8h=0.0500% | 54.75% APR | next: 20:00:00
[20:00:01] SIM   Would open: long $500 SOL spot + short $500 SOL futures
[20:00:01] OPP   BTC | 8h=0.0100% | 10.95% APR | next: 20:00:00
[20:00:01] SIM   Would open: long $500 BTC spot + short $500 BTC futures

  scans:48 open:2 funding:+$0.2500 shadow:+$1.4400 realised:+$0.0000
```

**Shadow funding** shows what you would have earned if all viable positions had been opened and funding had been collected — useful during dry runs to assess opportunity quality before going live.

---

## Extending the bot

**Add more coins** — Add to `SYMBOLS` in `.env`. Any coin with a USDT perpetual futures contract on Binance is supported.

**Limit orders** — The bot currently uses market orders for guaranteed fills. Switching to limit orders (LIMIT_MAKER) on the futures leg would reduce the futures fee from 0.02% to maker rates, but risks partial fills.

**Rate alerts** — Hook `engine.on('opportunityFound', ...)` in `index.ts` to send a Telegram or Discord notification when a high-rate opportunity appears.

**Position persistence** — The current in-memory position map is lost on restart. For production use, persist positions to SQLite in `openPosition()` and reload them on startup.

**Multi-exchange** — The strategy works on any exchange with perpetual futures. OKX and Bybit also have funding rates; adapting `binance.ts` to a second exchange and comparing rates across them can find the highest-yielding opportunities.