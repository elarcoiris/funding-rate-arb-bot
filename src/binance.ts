/**
 * binance.ts - Binance Spot + USDM Perpetual Futures client
 *
 * Spot API:    https://developers.binance.com/docs/binance-spot-api-docs/rest-api
 * Futures API: https://developers.binance.com/docs/derivatives/usds-margined-futures
 *
 * Spot orders  -> api.binance.com/api/v3/
 * Futures orders -> fapi.binance.com/fapi/v1/
 * Funding rates  -> fapi.binance.com/fapi/v1/premiumIndex
 */

import crypto from 'crypto';
import fetch from 'node-fetch';
import type { FundingRate, FuturesOrder, OrderSide, SpotOrder } from './types';

const SPOT_BASE    = 'https://api.binance.com';
const FUTURES_BASE = 'https://fapi.binance.com';

/** Convert an 8-hour funding rate to annualised APR */
export function annualise(rate8h: number, intervalHours = 8): number {
  return rate8h * (24 / intervalHours) * 365;
}

export class BinanceClient {
  private readonly apiKey:    string;
  private readonly apiSecret: string;

  constructor(apiKey: string, apiSecret: string) {
    this.apiKey    = apiKey;
    this.apiSecret = apiSecret;
  }

  // -- Auth ------------------------------------------------------------------

  private sign(qs: string): string {
    return crypto.createHmac('sha256', this.apiSecret).update(qs).digest('hex');
  }

  // -- REST helpers ----------------------------------------------------------

  private async get<T>(base: string, path: string, params: Record<string, string> = {}): Promise<T> {
    const qs  = new URLSearchParams(params).toString();
    const url = `${base}${path}${qs ? '?' + qs : ''}`;
    const res = await fetch(url);
    const data = await res.json() as T & { code?: number; msg?: string };
    if (typeof data === 'object' && data !== null && 'code' in data && (data as { code: number }).code < 0) {
      throw new Error(`Binance GET ${path}: [${(data as { code: number }).code}] ${(data as { msg: string }).msg}`);
    }
    return data;
  }

  private async signedGet<T>(base: string, path: string, params: Record<string, string> = {}): Promise<T> {
    const all = { ...params, timestamp: Date.now().toString() };
    const qs  = new URLSearchParams(all).toString();
    const url = `${base}${path}?${qs}&signature=${this.sign(qs)}`;
    const res = await fetch(url, { headers: { 'X-MBX-APIKEY': this.apiKey } });
    const data = await res.json() as T & { code?: number; msg?: string };
    if (typeof data === 'object' && data !== null && 'code' in data && (data as { code: number }).code < 0) {
      throw new Error(`Binance signed GET ${path}: [${(data as { code: number }).code}] ${(data as { msg: string }).msg}`);
    }
    return data;
  }

  private async signedPost<T>(base: string, path: string, params: Record<string, string> = {}): Promise<T> {
    const all = { ...params, timestamp: Date.now().toString() };
    const qs  = new URLSearchParams(all).toString();
    const url = `${base}${path}?${qs}&signature=${this.sign(qs)}`;
    const res = await fetch(url, { method: 'POST', headers: { 'X-MBX-APIKEY': this.apiKey } });
    const data = await res.json() as T & { code?: number; msg?: string };
    if (typeof data === 'object' && data !== null && 'code' in data && (data as { code: number }).code < 0) {
      throw new Error(`Binance POST ${path}: [${(data as { code: number }).code}] ${(data as { msg: string }).msg}`);
    }
    return data;
  }

  // -- Funding rates (public) ------------------------------------------------

  async getFundingRate(coin: string): Promise<FundingRate> {
    const symbol = `${coin}USDT`;

    const index = await this.get<{
      lastFundingRate: string;
      nextFundingTime: number;
    }>(FUTURES_BASE, '/fapi/v1/premiumIndex', { symbol });

    const history = await this.get<Array<{ fundingRate: string }>>(
      FUTURES_BASE, '/fapi/v1/fundingRate', { symbol, limit: '1' }
    );

    const currentRate = parseFloat(index.lastFundingRate);

    return {
      symbol,
      spotSymbol:     symbol,
      coin,
      currentRate,
      predictedRate:  history.length > 0 ? parseFloat(history[0].fundingRate) : currentRate,
      annualisedRate: annualise(currentRate),
      nextFundingTime: new Date(index.nextFundingTime),
      intervalHours:  8,
      fetchedAt:      new Date(),
    };
  }

  async getAllFundingRates(coins: string[]): Promise<FundingRate[]> {
    const results = await Promise.allSettled(coins.map(c => this.getFundingRate(c)));
    return results
      .filter((r): r is PromiseFulfilledResult<FundingRate> => r.status === 'fulfilled')
      .map(r => r.value)
      .sort((a, b) => Math.abs(b.annualisedRate) - Math.abs(a.annualisedRate));
  }

  // -- Prices (public) -------------------------------------------------------

  async getSpotPrice(symbol: string): Promise<number> {
    const data = await this.get<{ price: string }>(SPOT_BASE, '/api/v3/ticker/price', { symbol });
    return parseFloat(data.price);
  }

  async getFuturesPrice(symbol: string): Promise<number> {
    const data = await this.get<{ price: string }>(FUTURES_BASE, '/fapi/v1/ticker/price', { symbol });
    return parseFloat(data.price);
  }

  // -- Balances (private) ----------------------------------------------------

  async getSpotBalance(asset: string): Promise<number> {
    const data = await this.signedGet<{ balances: Array<{ asset: string; free: string }> }>(
      SPOT_BASE, '/api/v3/account'
    );
    const entry = data.balances.find(b => b.asset === asset);
    return entry ? parseFloat(entry.free) : 0;
  }

  async getFuturesBalance(): Promise<number> {
    const data = await this.signedGet<Array<{ asset: string; availableBalance: string }>>(
      FUTURES_BASE, '/fapi/v2/balance'
    );
    const usdt = data.find(b => b.asset === 'USDT');
    return usdt ? parseFloat(usdt.availableBalance) : 0;
  }

  // -- Futures setup (private) -----------------------------------------------

  async setLeverage(symbol: string, leverage: number): Promise<void> {
    await this.signedPost(FUTURES_BASE, '/fapi/v1/leverage', {
      symbol,
      leverage: leverage.toString(),
    });
  }

  async setHedgeMode(enabled: boolean): Promise<void> {
    try {
      await this.signedPost(FUTURES_BASE, '/fapi/v1/positionSide/dual', {
        dualSidePosition: enabled ? 'true' : 'false',
      });
    } catch (err) {
      if (!(err as Error).message.includes('-4059')) throw err; // ignore "no change"
    }
  }

  // -- Spot orders (private) -------------------------------------------------

  async placeSpotMarketOrder(symbol: string, side: OrderSide, quantity: number): Promise<SpotOrder> {
    const data = await this.signedPost<{
      orderId:             number;
      symbol:              string;
      side:                OrderSide;
      executedQty:         string;
      cummulativeQuoteQty: string;
      status:              SpotOrder['status'];
    }>(SPOT_BASE, '/api/v3/order', {
      symbol,
      side,
      type:     'MARKET',
      quantity: quantity.toFixed(8),
    });

    const qty   = parseFloat(data.executedQty);
    const spent = parseFloat(data.cummulativeQuoteQty);
    return {
      orderId:  data.orderId.toString(),
      symbol:   data.symbol,
      side:     data.side,
      quantity: qty,
      price:    qty > 0 ? spent / qty : 0,
      status:   data.status,
    };
  }

  // -- Futures orders (private) ----------------------------------------------

  async placeFuturesMarketOrder(
    symbol:       string,
    side:         OrderSide,
    quantity:     number,
    positionSide: 'LONG' | 'SHORT' | 'BOTH' = 'SHORT',
  ): Promise<FuturesOrder> {
    const data = await this.signedPost<{
      orderId:      number;
      symbol:       string;
      side:         OrderSide;
      positionSide: 'LONG' | 'SHORT' | 'BOTH';
      executedQty:  string;
      avgPrice:     string;
      status:       FuturesOrder['status'];
    }>(FUTURES_BASE, '/fapi/v1/order', {
      symbol,
      side,
      positionSide,
      type:     'MARKET',
      quantity: quantity.toFixed(8),
    });

    return {
      orderId:      data.orderId.toString(),
      symbol:       data.symbol,
      side:         data.side,
      positionSide: data.positionSide,
      quantity:     parseFloat(data.executedQty),
      price:        parseFloat(data.avgPrice),
      status:       data.status,
    };
  }

  async getFuturesPosition(symbol: string): Promise<{
    positionAmt: number; entryPrice: number; unRealizedProfit: number;
  } | null> {
    const data = await this.signedGet<Array<{
      symbol: string; positionAmt: string; entryPrice: string;
      unRealizedProfit: string; positionSide: string;
    }>>(FUTURES_BASE, '/fapi/v2/positionRisk', { symbol });

    const pos = data.find(p => p.positionSide === 'SHORT' || p.positionSide === 'BOTH');
    if (!pos || parseFloat(pos.positionAmt) === 0) return null;
    return {
      positionAmt:      parseFloat(pos.positionAmt),
      entryPrice:       parseFloat(pos.entryPrice),
      unRealizedProfit: parseFloat(pos.unRealizedProfit),
    };
  }

  // -- Funding income (private) ----------------------------------------------

  async getFundingIncome(symbol: string, since: Date): Promise<number> {
    const data = await this.signedGet<Array<{ income: string; time: number }>>(
      FUTURES_BASE, '/fapi/v1/income', {
        symbol,
        incomeType: 'FUNDING_FEE',
        startTime:  since.getTime().toString(),
        limit:      '100',
      }
    );
    return data.reduce((sum, e) => sum + parseFloat(e.income), 0);
  }

  // -- Exchange info (public) ------------------------------------------------

  async getFuturesSymbols(): Promise<string[]> {
    const data = await this.get<{
      symbols: Array<{ symbol: string; status: string; contractType: string }>;
    }>(FUTURES_BASE, '/fapi/v1/exchangeInfo');
    return data.symbols
      .filter(s => s.status === 'TRADING' && s.contractType === 'PERPETUAL')
      .map(s => s.symbol);
  }
}
