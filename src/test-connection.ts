/**
 * test-connection.ts - Pre-flight connectivity and rate snapshot
 */

import { readFileSync, existsSync } from 'fs';
import { BinanceClient, annualise } from './binance';
import { ROUND_TRIP_FEE_PCT } from './engine';

function loadEnv(): void {
  const envPath = `${__dirname}/../.env`;
  if (!existsSync(envPath)) return;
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

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m',
} as const;

async function test(label: string, fn: () => Promise<string>): Promise<boolean> {
  process.stdout.write(`  ${label.padEnd(45, '.')}`);
  try {
    const result = await fn();
    console.log(` ${C.green}OK${C.reset}  ${result}`);
    return true;
  } catch (err) {
    console.log(` ${C.red}FAIL${C.reset}  ${(err as Error).message}`);
    return false;
  }
}

async function main(): Promise<void> {
  console.log(`\n${C.cyan}${C.bold}Funding Rate Arb Bot - Connection Test${C.reset}\n`);

  const client = new BinanceClient(
    process.env['BINANCE_API_KEY']    ?? '',
    process.env['BINANCE_API_SECRET'] ?? '',
  );

  const COINS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP'];

  console.log(`${C.bold}Phase 1 - Public endpoints${C.reset}`);
  await test('Futures exchange info', async () => {
    const syms = await client.getFuturesSymbols();
    return `${syms.length} perpetual contracts`;
  });
  await test('BTC spot price', async () => `$${(await client.getSpotPrice('BTCUSDT')).toLocaleString()}`);
  await test('BTC futures price', async () => `$${(await client.getFuturesPrice('BTCUSDT')).toLocaleString()}`);

  console.log(`\n${C.bold}Phase 2 - Funding rates snapshot${C.reset}`);
  let rates: Awaited<ReturnType<typeof client.getAllFundingRates>> = [];
  await test(`Funding rates for ${COINS.join(', ')}`, async () => {
    rates = await client.getAllFundingRates(COINS);
    return `${rates.length} fetched`;
  });

  if (rates.length > 0) {
    console.log();
    console.log(`  ${'Coin'.padEnd(8)} ${'8h Rate'.padEnd(12)} ${'APR'.padEnd(14)} Next funding`);
    console.log(`  ${'-'.repeat(55)}`);
    for (const r of rates) {
      const col = Math.abs(r.annualisedRate) >= 0.10 ? C.green : C.dim;
      console.log(
        `  ${col}${r.coin.padEnd(8)} ${(r.currentRate * 100).toFixed(4).padEnd(11)}%  ` +
        `${(r.annualisedRate * 100).toFixed(2).padEnd(13)}%  ` +
        `${new Date(r.nextFundingTime).toLocaleTimeString()}${C.reset}`
      );
    }
    const best = rates[0];
    if (best) {
      console.log(`\n  Best: ${best.coin} at ${(best.annualisedRate * 100).toFixed(2)}% APR`);
      console.log(`  Expected per 8h on $500: $${(Math.abs(best.currentRate) * 500).toFixed(4)}`);
      console.log(`  Round-trip fee on $500:  $${(500 * ROUND_TRIP_FEE_PCT).toFixed(4)}`);
    }
  }

  console.log(`\n${C.bold}Phase 3 - Spot/futures basis${C.reset}`);
  for (const coin of ['BTC', 'ETH']) {
    await test(`${coin} spot vs futures basis`, async () => {
      const [spot, fut] = await Promise.all([
        client.getSpotPrice(`${coin}USDT`),
        client.getFuturesPrice(`${coin}USDT`),
      ]);
      const basis = ((fut - spot) / spot * 100).toFixed(4);
      return `spot=$${spot.toLocaleString()} futures=$${fut.toLocaleString()} basis=${basis}%`;
    });
  }

  console.log(`\n${C.bold}Phase 4 - Authenticated checks (requires API keys)${C.reset}`);
  const hasKeys = process.env['BINANCE_API_KEY'] && !process.env['BINANCE_API_KEY']?.includes('your_');
  if (hasKeys) {
    await test('Spot USDT balance',  async () => `$${(await client.getSpotBalance('USDT')).toFixed(2)}`);
    await test('Spot BTC balance',   async () => `${(await client.getSpotBalance('BTC')).toFixed(6)} BTC`);
    await test('Futures balance',    async () => `$${(await client.getFuturesBalance()).toFixed(2)}`);
  } else {
    console.log(`  ${C.yellow}No API keys set - skipping${C.reset}`);
  }

  console.log(`\n${C.bold}Fee breakeven reference${C.reset}`);
  console.log(`  Round-trip cost: ${(ROUND_TRIP_FEE_PCT * 100).toFixed(3)}%`);
  console.log(`  Breakeven APR:   ${(annualise(ROUND_TRIP_FEE_PCT) * 100).toFixed(2)}%`);
  console.log(`  Recommended min: 10%+ APR`);
  console.log(`\n${C.green}Test complete.${C.reset}`);
  console.log(`  npm run dry-run    # scan rates, no orders`);
  console.log(`  npm start          # live trading\n`);
}

main().catch((err: unknown) => {
  console.error(`\n${C.red}Fatal: ${(err as Error).message}${C.reset}\n`);
  process.exit(1);
});
