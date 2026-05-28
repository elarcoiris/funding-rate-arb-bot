import type { FundingRate, FuturesOrder, SpotOrder } from '../src/types';

export function makeFundingRate(coin: string, rate8h: number): FundingRate {
  return {
    symbol:          `${coin}USDT`,
    spotSymbol:      `${coin}USDT`,
    coin,
    currentRate:     rate8h,
    predictedRate:   rate8h,
    annualisedRate:  rate8h * 3 * 365,
    nextFundingTime: new Date(Date.now() + 4 * 3600 * 1000),
    intervalHours:   8,
    fetchedAt:       new Date(),
  };
}

export function makeSpotOrder(symbol: string, qty: number, price: number): SpotOrder {
  return { orderId: `spot-${Date.now()}`, symbol, side: 'BUY', quantity: qty, price, status: 'FILLED' };
}

export function makeFuturesOrder(symbol: string, qty: number, price: number): FuturesOrder {
  return { orderId: `fut-${Date.now()}`, symbol, side: 'SELL', positionSide: 'SHORT', quantity: qty, price, status: 'FILLED' };
}

export class MockBinanceClient {
  getFundingRate          = jest.fn<Promise<FundingRate>, [string]>();
  getAllFundingRates       = jest.fn<Promise<FundingRate[]>, [string[]]>();
  getSpotPrice            = jest.fn<Promise<number>, [string]>();
  getFuturesPrice         = jest.fn<Promise<number>, [string]>();
  getSpotBalance          = jest.fn<Promise<number>, [string]>();
  getFuturesBalance       = jest.fn<Promise<number>, []>();
  setLeverage             = jest.fn<Promise<void>, [string, number]>();
  setHedgeMode            = jest.fn<Promise<void>, [boolean]>();
  placeSpotMarketOrder    = jest.fn<Promise<SpotOrder>, [string, 'BUY' | 'SELL', number]>();
  placeFuturesMarketOrder = jest.fn<Promise<FuturesOrder>, [string, 'BUY' | 'SELL', number, 'LONG' | 'SHORT' | 'BOTH']>();
  getFuturesPosition      = jest.fn<Promise<null>, [string]>();
  getFundingIncome        = jest.fn<Promise<number>, [string, Date]>();
  getFuturesSymbols       = jest.fn<Promise<string[]>, []>();
}

export function makeMockClient(): MockBinanceClient {
  const c = new MockBinanceClient();
  c.getAllFundingRates.mockResolvedValue([
    makeFundingRate('BTC', 0.0001),
    makeFundingRate('ETH', 0.00015),
    makeFundingRate('SOL', 0.0002),
  ]);
  c.getFundingRate.mockImplementation(async (coin) => makeFundingRate(coin, 0.0001));
  c.getSpotPrice.mockResolvedValue(50000);
  c.getFuturesPrice.mockResolvedValue(50050);
  c.getSpotBalance.mockResolvedValue(10000);
  c.getFuturesBalance.mockResolvedValue(10000);
  c.setLeverage.mockResolvedValue(undefined);
  c.setHedgeMode.mockResolvedValue(undefined);
  c.placeSpotMarketOrder.mockImplementation(async (symbol, _side, qty) =>
    makeSpotOrder(symbol, qty, 50000));
  c.placeFuturesMarketOrder.mockImplementation(async (symbol, _side, qty) =>
    makeFuturesOrder(symbol, qty, 50050));
  c.getFuturesPosition.mockResolvedValue(null);
  c.getFundingIncome.mockResolvedValue(0);
  c.getFuturesSymbols.mockResolvedValue(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
  return c;
}
