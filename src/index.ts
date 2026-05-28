/**
 * index.ts - Funding Rate Arbitrage Bot
 *
 * Usage:
 *   cp .env.example .env
 *   npm run dry-run     # scan rates, log opportunities, no orders
 *   npm start           # live trading (set DRY_RUN=false first)
 */

import { readFileSync, existsSync } from 'fs';
import { BinanceClient, annualise } from './binance';
import { FundingRateEngine, ROUND_TRIP_FEE_PCT } from './engine';
import type { BotConfig, FundingRate, Position } from './types';

// -- Load .env ---------------------------------------------------------------

function loadEnv(): void {
  const envPath = `${__dirname}/../.env`;
  if (!existsSync(envPath)) {
    console.error('ERROR: .env not found. Copy .env.example -> .env and add your API keys.');
    process.exit(1);
  }
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key) process.env[key] = val;
  }
}
loadEnv();

// -- Config ------------------------------------------------------------------

const cfg: BotConfig = {
  apiKey:            process.env['BINANCE_API_KEY']     ?? '',
  apiSecret:         process.env['BINANCE_API_SECRET']  ?? '',
  symbols:           (process.env['SYMBOLS'] ?? 'BTC,ETH,SOL,BNB,XRP,DOGE,AVAX,LINK,MATIC,DOT')
                       .split(',').map(s => s.trim()).filter(Boolean),
  minFundingRateApr: parseFloat(process.env['MIN_FUNDING_RATE_APR'] ?? '10')  / 100,
  closeThresholdApr: parseFloat(process.env['CLOSE_THRESHOLD_APR']  ?? '2')   / 100,
  positionSizeUsdt:  parseFloat(process.env['POSITION_SIZE_USDT']   ?? '500'),
  maxPositions:      parseInt(process.env['MAX_POSITIONS']           ?? '3'),
  futuresLeverage:   parseInt(process.env['FUTURES_LEVERAGE']        ?? '1'),
  pollIntervalMs:    parseInt(process.env['POLL_INTERVAL_MS']        ?? '30000'),
  minHoldMs:         parseInt(process.env['MIN_HOLD_MS']             ?? '28800000'),
  dryRun:            (process.env['DRY_RUN'] ?? 'true') !== 'false',
};

// -- Terminal helpers --------------------------------------------------------

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m',
  cyan:  '\x1b[36m', magenta: '\x1b[35m',
} as const;

const ts   = (): string => new Date().toTimeString().slice(0, 8);
const pct  = (v: number, d = 4): string => (v * 100).toFixed(d) + '%';
const apr  = (v: number): string => (v * 100).toFixed(2) + '% APR';
const usd  = (v: number): string => (v >= 0 ? '+' : '') + '$' + Math.abs(v).toFixed(4);
const mins = (ms: number): string => `${Math.floor(ms / 60000)}m`;

function log(color: string, label: string, msg: string): void {
  console.log(`${C.dim}[${ts()}]${C.reset} ${color}${C.bold}${label}${C.reset} ${msg}`);
}

// -- Banner ------------------------------------------------------------------

function printBanner(): void {
  console.log();
  console.log(`${C.cyan}${C.bold}+============================================================+`);
  console.log(`|       Binance Funding Rate Arbitrage Bot  v1.0            |`);
  console.log(`+============================================================+${C.reset}`);
  console.log();
  console.log(`  Mode:          ${cfg.dryRun ? C.yellow + 'DRY RUN (no real orders)' : C.green + 'LIVE TRADING'}${C.reset}`);
  console.log(`  Symbols:       ${cfg.symbols.join(', ')}`);
  console.log(`  Position size: $${cfg.positionSizeUsdt} per leg`);
  console.log(`  Max positions: ${cfg.maxPositions}`);
  console.log(`  Leverage:      ${cfg.futuresLeverage}x (futures short leg)`);
  console.log(`  Open at:       ${apr(cfg.minFundingRateApr)}`);
  console.log(`  Close at:      ${apr(cfg.closeThresholdApr)}`);
  console.log(`  Min hold:      ${mins(cfg.minHoldMs)}`);
  console.log(`  Breakeven:     ${pct(ROUND_TRIP_FEE_PCT)} per round-trip = ${apr(annualise(ROUND_TRIP_FEE_PCT))}`);
  console.log();
  if (cfg.dryRun) {
    console.log(`${C.yellow}  WARNING: DRY_RUN=true - set DRY_RUN=false in .env to trade live${C.reset}`);
    console.log();
  }
}

// -- Rate table --------------------------------------------------------------

function printRates(rates: FundingRate[]): void {
  console.log(`\n${C.dim}  ${'Coin'.padEnd(8)} ${'8h Rate'.padEnd(12)} ${'APR'.padEnd(14)} ${'Next funding'.padEnd(16)} Status${C.reset}`);
  console.log(`${C.dim}  ${'-'.repeat(60)}${C.reset}`);
  for (const r of rates.slice(0, 10)) {
    const viable = Math.abs(r.annualisedRate) >= cfg.minFundingRateApr;
    const col    = viable ? C.green : C.dim;
    console.log(
      `  ${col}${r.coin.padEnd(8)} ${pct(r.currentRate, 4).padEnd(11)}  ` +
      `${apr(r.annualisedRate).padEnd(14)} ` +
      `${new Date(r.nextFundingTime).toLocaleTimeString().padEnd(16)} ` +
      `${viable ? 'VIABLE' : '-'}${C.reset}`
    );
  }
  console.log();
}

// -- Main --------------------------------------------------------------------

async function main(): Promise<void> {
  printBanner();

  const client = new BinanceClient(cfg.apiKey, cfg.apiSecret);
  const engine = new FundingRateEngine({
    client,
    symbols:           cfg.symbols,
    minFundingRateApr: cfg.minFundingRateApr,
    closeThresholdApr: cfg.closeThresholdApr,
    positionSizeUsdt:  cfg.positionSizeUsdt,
    maxPositions:      cfg.maxPositions,
    futuresLeverage:   cfg.futuresLeverage,
    minHoldMs:         cfg.minHoldMs,
    dryRun:            cfg.dryRun,
  });

  engine.on('ratesUpdated', (rates: FundingRate[]) => {
    printRates(rates);
    const positions = engine.getPositions();
    if (positions.length > 0) {
      log(C.cyan, 'POSITIONS', `${positions.length} open`);
      for (const p of positions) {
        const heldH = ((Date.now() - p.openedAt.getTime()) / 3600000).toFixed(1);
        log(C.dim, '  -', `${p.coin} held=${heldH}h funding=${usd(p.fundingCollected)} rate@open=${apr(p.fundingRateAtOpen)}`);
      }
    }
  });

  engine.on('opportunityFound', (rate: FundingRate) => {
    log(C.green, 'OPP',
      `${rate.coin} | 8h=${pct(rate.currentRate)} | ${apr(rate.annualisedRate)} | ` +
      `next: ${new Date(rate.nextFundingTime).toLocaleTimeString()}`
    );
    if (cfg.dryRun) {
      log(C.yellow, 'SIM',
        `Would open: long $${cfg.positionSizeUsdt} ${rate.coin} spot + short $${cfg.positionSizeUsdt} ${rate.coin} futures`
      );
    }
  });

  engine.on('positionOpened', (pos: Position) => {
    log(C.green, 'OPEN',
      `${pos.coin} | spot=${pos.spotEntryPrice} | futures=${pos.futuresEntryPrice} | ` +
      `qty=${pos.spotQty.toFixed(6)} | ${apr(pos.fundingRateAtOpen)}`
    );
  });

  engine.on('positionClosed', (pos: Position) => {
    log(C.magenta, 'CLOSE',
      `${pos.coin} | funding=${usd(pos.fundingCollected)} | P&L=${usd(pos.realisedPnl)} | ` +
      `total=${usd(engine.stats.totalRealisedPnl)}`
    );
  });

  engine.on('fundingCollected', (pos: Position, amount: number) => {
    log(C.green, 'FUND', `${pos.coin} received ${usd(amount)} | total=${usd(pos.fundingCollected)}`);
  });

  engine.on('error', (message: string, err?: Error) => {
    log(C.red, 'ERR', `${message}${err ? ': ' + err.message : ''}`);
  });

  // Enable hedge mode for simultaneous long/short on same symbol
  if (!cfg.dryRun) {
    log(C.cyan, 'INIT', 'Enabling futures hedge mode...');
    try {
      await client.setHedgeMode(true);
      log(C.green, 'OK', 'Hedge mode enabled');
    } catch (err) {
      log(C.red, 'ERR', `Could not enable hedge mode: ${(err as Error).message}`);
      process.exit(1);
    }
  }

  log(C.cyan, 'SCAN', `Scanning ${cfg.symbols.length} symbols every ${cfg.pollIntervalMs / 1000}s...`);
  await engine.scan();
  setInterval(() => void engine.scan(), cfg.pollIntervalMs);

  // Stats ticker
  setInterval(() => {
    const s = engine.stats;
    process.stdout.write(
      `\r${C.dim}  scans:${s.scans} open:${engine.getPositions().length} ` +
      `funding:${usd(s.totalFundingEarned)} shadow:${usd(s.shadowFundingEarned)} ` +
      `realised:${usd(s.totalRealisedPnl)}${C.reset}   `
    );
  }, 10_000);
}

main().catch((err: unknown) => {
  console.error(`\n${C.red}Fatal: ${(err as Error).message}${C.reset}`);
  process.exit(1);
});
