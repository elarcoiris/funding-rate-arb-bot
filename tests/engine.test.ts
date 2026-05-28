import { FundingRateEngine, ROUND_TRIP_FEE_PCT } from '../src/engine';
import { annualise } from '../src/binance';
import { makeMockClient, makeFundingRate } from './mocks';

function makeEngine(overrides: Partial<{
  minFundingRateApr: number;
  closeThresholdApr: number;
  positionSizeUsdt:  number;
  maxPositions:      number;
  minHoldMs:         number;
  dryRun:            boolean;
}> = {}) {
  const client = makeMockClient();
  const engine = new FundingRateEngine({
    client:            client as never,
    symbols:           ['BTC', 'ETH', 'SOL'],
    minFundingRateApr: overrides.minFundingRateApr ?? 0.10,
    closeThresholdApr: overrides.closeThresholdApr ?? 0.02,
    positionSizeUsdt:  overrides.positionSizeUsdt  ?? 500,
    maxPositions:      overrides.maxPositions      ?? 3,
    futuresLeverage:   1,
    minHoldMs:         overrides.minHoldMs         ?? 0,
    dryRun:            overrides.dryRun            ?? true,
  });
  return { engine, client };
}

// Helper: open a real position via mock client
async function openBtcPosition(engine: FundingRateEngine, client: ReturnType<typeof makeMockClient>) {
  client.placeSpotMarketOrder.mockResolvedValueOnce(
    { orderId: 'spot-open', symbol: 'BTCUSDT', side: 'BUY', quantity: 0.01, price: 50000, status: 'FILLED' }
  );
  client.placeFuturesMarketOrder.mockResolvedValueOnce(
    { orderId: 'fut-open', symbol: 'BTCUSDT', side: 'SELL', positionSide: 'SHORT', quantity: 0.01, price: 50050, status: 'FILLED' }
  );
  return engine.openPosition(makeFundingRate('BTC', 0.001));
}

// -- annualise() -------------------------------------------------------------

describe('annualise()', () => {
  test('0.01% per 8h = ~10.95% APR', () => {
    expect(annualise(0.0001)).toBeCloseTo(0.0001 * 3 * 365, 4);
  });

  test('negative rate annualises to negative APR', () => {
    expect(annualise(-0.0001)).toBeLessThan(0);
  });

  test('zero rate gives zero APR', () => {
    expect(annualise(0)).toBe(0);
  });

  test('custom interval scales correctly', () => {
    expect(annualise(0.0001, 4)).toBeCloseTo(0.0001 * 6 * 365, 4);
  });
});

// -- ROUND_TRIP_FEE_PCT ------------------------------------------------------

describe('ROUND_TRIP_FEE_PCT', () => {
  test('is 0.20%', () => {
    expect(ROUND_TRIP_FEE_PCT).toBe(0.002);
  });

  test('is positive', () => {
    expect(ROUND_TRIP_FEE_PCT).toBeGreaterThan(0);
  });
});

// -- isViable() --------------------------------------------------------------

describe('FundingRateEngine.isViable()', () => {
  test('true when rate exceeds threshold and no position exists', () => {
    const { engine } = makeEngine({ minFundingRateApr: 0.10 });
    expect(engine.isViable(makeFundingRate('BTC', 0.001))).toBe(true);
  });

  test('false when annualised rate below threshold', () => {
    const { engine } = makeEngine({ minFundingRateApr: 0.50 });
    expect(engine.isViable(makeFundingRate('BTC', 0.0001))).toBe(false);
  });

  test('false when 8h rate too small to cover round-trip fees', () => {
    const { engine } = makeEngine({ minFundingRateApr: 0.001 });
    // 0.001% per 8h << 0.2% round-trip cost
    expect(engine.isViable(makeFundingRate('BTC', 0.00001))).toBe(false);
  });

  test('false when coin already has an open position', async () => {
    const { engine, client } = makeEngine({ minFundingRateApr: 0.10, dryRun: false });
    await openBtcPosition(engine, client);
    expect(engine.isViable(makeFundingRate('BTC', 0.001))).toBe(false);
  });

  test('false when at max positions', async () => {
    const { engine, client } = makeEngine({ minFundingRateApr: 0.10, maxPositions: 1, dryRun: false });
    await openBtcPosition(engine, client);
    expect(engine.isViable(makeFundingRate('ETH', 0.001))).toBe(false);
  });

  test('true for negative rates with sufficient magnitude', () => {
    const { engine } = makeEngine({ minFundingRateApr: 0.10 });
    expect(engine.isViable(makeFundingRate('BTC', -0.001))).toBe(true);
  });
});

// -- shouldClose() -----------------------------------------------------------

describe('FundingRateEngine.shouldClose()', () => {
  test('false when min hold time not elapsed', async () => {
    const { engine, client } = makeEngine({ minHoldMs: 999_999_999, dryRun: false });
    await openBtcPosition(engine, client);
    const pos = engine.getPosition('BTC')!;
    expect(engine.shouldClose(pos, makeFundingRate('BTC', 0.00001))).toBe(false);
  });

  test('false for closed position', async () => {
    const { engine, client } = makeEngine({ minHoldMs: 0, dryRun: false });
    await openBtcPosition(engine, client);
    const pos = engine.getPosition('BTC')!;
    pos.status = 'closed';
    expect(engine.shouldClose(pos, makeFundingRate('BTC', 0.00001))).toBe(false);
  });

  test('true when rate flips sign after minHold', async () => {
    const { engine, client } = makeEngine({ minHoldMs: 0, dryRun: false });
    await openBtcPosition(engine, client); // opened with positive rate
    const pos = engine.getPosition('BTC')!;
    pos.openedAt = new Date(Date.now() - 1);
    expect(engine.shouldClose(pos, makeFundingRate('BTC', -0.001))).toBe(true);
  });

  test('true when rate below closeThreshold after minHold', async () => {
    const { engine, client } = makeEngine({
      minHoldMs: 0, closeThresholdApr: 0.50, dryRun: false,
    });
    await openBtcPosition(engine, client);
    const pos = engine.getPosition('BTC')!;
    pos.openedAt = new Date(Date.now() - 1);
    // Rate of 0.00001 per 8h annualises to ~0.33% APR < 50% threshold
    expect(engine.shouldClose(pos, makeFundingRate('BTC', 0.00001))).toBe(true);
  });
});

// -- openPosition() ----------------------------------------------------------

describe('FundingRateEngine.openPosition()', () => {
  test('places spot BUY and futures SELL', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    await openBtcPosition(engine, client);
    expect(client.placeSpotMarketOrder).toHaveBeenCalledWith('BTCUSDT', 'BUY', expect.any(Number));
    expect(client.placeFuturesMarketOrder).toHaveBeenCalledWith('BTCUSDT', 'SELL', expect.any(Number), 'SHORT');
  });

  test('sets leverage before placing futures order', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    await openBtcPosition(engine, client);
    expect(client.setLeverage).toHaveBeenCalledWith('BTCUSDT', 1);
  });

  test('emits positionOpened', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    const handler = jest.fn();
    engine.on('positionOpened', handler);
    await openBtcPosition(engine, client);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('increments positionsOpened stat', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    await openBtcPosition(engine, client);
    expect(engine.stats.positionsOpened).toBe(1);
  });

  test('records coin and rate at open', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    await openBtcPosition(engine, client);
    const pos = engine.getPosition('BTC');
    expect(pos?.coin).toBe('BTC');
    expect(pos?.fundingRateAtOpen).toBeGreaterThan(0);
  });

  test('calculates quantity from positionSize / price', async () => {
    const { engine, client } = makeEngine({ positionSizeUsdt: 1000, dryRun: false });
    client.getSpotPrice.mockResolvedValue(50000);
    await openBtcPosition(engine, client);
    // 1000 / 50000 = 0.02 BTC
    expect(client.placeSpotMarketOrder).toHaveBeenCalledWith(
      'BTCUSDT', 'BUY', expect.closeTo(0.02, 5)
    );
  });

  test('emits error and returns null when spot order fails', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    client.placeSpotMarketOrder.mockRejectedValue(new Error('Insufficient balance'));
    const errorHandler = jest.fn();
    engine.on('error', errorHandler);
    const result = await engine.openPosition(makeFundingRate('BTC', 0.001));
    expect(result).toBeNull();
    expect(errorHandler).toHaveBeenCalledTimes(1);
  });
});

// -- closePosition() ---------------------------------------------------------

describe('FundingRateEngine.closePosition()', () => {
  async function openAndSetupClose(engine: FundingRateEngine, client: ReturnType<typeof makeMockClient>) {
    client.placeSpotMarketOrder
      .mockResolvedValueOnce({ orderId: 'so', symbol: 'BTCUSDT', side: 'BUY',  quantity: 0.01, price: 50000, status: 'FILLED' })
      .mockResolvedValueOnce({ orderId: 'sc', symbol: 'BTCUSDT', side: 'SELL', quantity: 0.01, price: 50100, status: 'FILLED' });
    client.placeFuturesMarketOrder
      .mockResolvedValueOnce({ orderId: 'fo', symbol: 'BTCUSDT', side: 'SELL', positionSide: 'SHORT', quantity: 0.01, price: 50050, status: 'FILLED' })
      .mockResolvedValueOnce({ orderId: 'fc', symbol: 'BTCUSDT', side: 'BUY',  positionSide: 'SHORT', quantity: 0.01, price: 50020, status: 'FILLED' });
    return engine.openPosition(makeFundingRate('BTC', 0.001));
  }

  test('places spot SELL and futures BUY', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    await openAndSetupClose(engine, client);
    await engine.closePosition(engine.getPosition('BTC')!);
    expect(client.placeSpotMarketOrder).toHaveBeenCalledWith('BTCUSDT', 'SELL', expect.any(Number));
    expect(client.placeFuturesMarketOrder).toHaveBeenCalledWith('BTCUSDT', 'BUY', expect.any(Number), 'SHORT');
  });

  test('emits positionClosed and increments stat', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    await openAndSetupClose(engine, client);
    const handler = jest.fn();
    engine.on('positionClosed', handler);
    await engine.closePosition(engine.getPosition('BTC')!);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(engine.stats.positionsClosed).toBe(1);
  });

  test('removes position from active map', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    await openAndSetupClose(engine, client);
    await engine.closePosition(engine.getPosition('BTC')!);
    expect(engine.getPosition('BTC')).toBeUndefined();
    expect(engine.getPositions()).toHaveLength(0);
  });

  test('calculates realised P&L including funding and basis', async () => {
    const { engine, client } = makeEngine({ positionSizeUsdt: 500, dryRun: false });
    await openAndSetupClose(engine, client);
    const pos = engine.getPosition('BTC')!;
    pos.fundingCollected = 0.5;
    await engine.closePosition(pos);
    // spotPnl:    (50100 - 50000) * 0.01 = +$1.00
    // futuresPnl: (50050 - 50020) * 0.01 = +$0.30
    // fees:       500 * 0.002             = -$1.00
    // total:      0.5 + 1.0 + 0.30 - 1.0 = $0.80
    expect(engine.stats.totalRealisedPnl).toBeCloseTo(0.80, 1);
  });

  test('does not close an already-closed position', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    await openAndSetupClose(engine, client);
    const pos = engine.getPosition('BTC')!;
    pos.status = 'closed';
    await engine.closePosition(pos);
    expect(client.placeSpotMarketOrder).toHaveBeenCalledTimes(1); // only the open call
  });
});

// -- scan() ------------------------------------------------------------------

describe('FundingRateEngine.scan()', () => {
  test('increments scans on each call', async () => {
    const { engine } = makeEngine({ dryRun: true });
    await engine.scan();
    await engine.scan();
    expect(engine.stats.scans).toBe(2);
  });

  test('emits ratesUpdated on each scan', async () => {
    const { engine } = makeEngine({ dryRun: true });
    const handler = jest.fn();
    engine.on('ratesUpdated', handler);
    await engine.scan();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('emits opportunityFound when viable rate present', async () => {
    const { engine, client } = makeEngine({ minFundingRateApr: 0.10, dryRun: true });
    // SOL at 0.002/8h = ~21.9% APR > 10% threshold
    client.getAllFundingRates.mockResolvedValue([makeFundingRate('SOL', 0.002)]);
    const handler = jest.fn();
    engine.on('opportunityFound', handler);
    await engine.scan();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].coin).toBe('SOL');
  });

  test('does not open positions in dry-run mode', async () => {
    const { engine, client } = makeEngine({ minFundingRateApr: 0.10, dryRun: true });
    client.getAllFundingRates.mockResolvedValue([makeFundingRate('BTC', 0.002)]);
    await engine.scan();
    expect(client.placeSpotMarketOrder).not.toHaveBeenCalled();
  });

  test('opens position in live mode when viable', async () => {
    const { engine, client } = makeEngine({ minFundingRateApr: 0.10, dryRun: false });
    client.getAllFundingRates.mockResolvedValue([makeFundingRate('BTC', 0.002)]);
    await engine.scan();
    expect(client.placeSpotMarketOrder).toHaveBeenCalledTimes(1);
  });

  test('handles rate fetch failure gracefully', async () => {
    const { engine, client } = makeEngine({ dryRun: true });
    client.getAllFundingRates.mockRejectedValue(new Error('Network error'));
    const errorHandler = jest.fn();
    engine.on('error', errorHandler);
    await expect(engine.scan()).resolves.not.toThrow();
    expect(errorHandler).toHaveBeenCalledTimes(1);
  });

  test('shadow funding accumulates for existing open positions', async () => {
    const { engine, client } = makeEngine({ minFundingRateApr: 0.10, dryRun: false });
    client.getAllFundingRates.mockResolvedValue([makeFundingRate('BTC', 0.002)]);
    // Open a position
    await engine.scan();
    const before = engine.stats.shadowFundingEarned;
    // Scan again — now position exists so shadow accumulates
    await engine.scan();
    expect(engine.stats.shadowFundingEarned).toBeGreaterThan(before);
  });
});

// -- getPositions() ----------------------------------------------------------

describe('FundingRateEngine.getPositions()', () => {
  test('empty initially', () => {
    const { engine } = makeEngine();
    expect(engine.getPositions()).toHaveLength(0);
  });

  test('returns open positions after opening', async () => {
    const { engine, client } = makeEngine({ dryRun: false });
    await openBtcPosition(engine, client);
    expect(engine.getPositions()).toHaveLength(1);
    expect(engine.getPositions()[0].coin).toBe('BTC');
  });
});
