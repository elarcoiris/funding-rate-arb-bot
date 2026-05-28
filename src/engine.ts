/**
 * engine.ts - Funding rate arbitrage engine
 *
 * Manages the full lifecycle of delta-neutral positions:
 *
 *   OPEN  - rate >= minFundingRateApr AND single funding payment > round-trip fees
 *   HOLD  - collect funding every 8h, track P&L
 *   CLOSE - rate drops below closeThresholdApr OR flips sign, after minHoldMs
 *
 *   P&L = funding collected + (spot exit - spot entry) * qty
 *               + (futures entry - futures exit) * qty - round-trip fees
 */

import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import type { BinanceClient } from './binance';
import type { BotStats, FundingRate, Position, PositionStatus } from './types';

// Approximate round-trip fee (open + close, spot + futures, both legs)
// Spot maker 0.08% x2 + Futures maker 0.02% x2 = 0.20%
export const ROUND_TRIP_FEE_PCT = 0.002;

// -- Typed events ------------------------------------------------------------

interface EngineEvents {
  ratesUpdated:     (rates: FundingRate[]) => void;
  opportunityFound: (rate: FundingRate) => void;
  positionOpened:   (position: Position) => void;
  positionClosed:   (position: Position) => void;
  fundingCollected: (position: Position, amount: number) => void;
  error:            (message: string, err?: Error) => void;
}

export interface EngineOptions {
  client:             BinanceClient;
  symbols:            string[];
  minFundingRateApr:  number;
  closeThresholdApr:  number;
  positionSizeUsdt:   number;
  maxPositions:       number;
  futuresLeverage:    number;
  minHoldMs:          number;
  dryRun:             boolean;
}

export class FundingRateEngine extends EventEmitter {
  private readonly client:            BinanceClient;
  private readonly symbols:           string[];
  private readonly minFundingRateApr: number;
  private readonly closeThresholdApr: number;
  private readonly positionSizeUsdt:  number;
  private readonly maxPositions:      number;
  private readonly futuresLeverage:   number;
  private readonly minHoldMs:         number;
  private readonly dryRun:            boolean;

  private positions: Map<string, Position> = new Map();

  public readonly stats: BotStats = {
    scans:               0,
    positionsOpened:     0,
    positionsClosed:     0,
    totalFundingEarned:  0,
    totalRealisedPnl:    0,
    shadowFundingEarned: 0,
  };

  constructor(opts: EngineOptions) {
    super();
    this.client            = opts.client;
    this.symbols           = opts.symbols;
    this.minFundingRateApr = opts.minFundingRateApr;
    this.closeThresholdApr = opts.closeThresholdApr;
    this.positionSizeUsdt  = opts.positionSizeUsdt;
    this.maxPositions      = opts.maxPositions;
    this.futuresLeverage   = opts.futuresLeverage;
    this.minHoldMs         = opts.minHoldMs;
    this.dryRun            = opts.dryRun;
  }

  emit<K extends keyof EngineEvents>(event: K, ...args: Parameters<EngineEvents[K]>): boolean {
    return super.emit(event, ...args);
  }
  on<K extends keyof EngineEvents>(event: K, listener: EngineEvents[K]): this {
    return super.on(event, listener);
  }

  // -- Opportunity evaluation ------------------------------------------------

  isViable(rate: FundingRate): boolean {
    if (this.positions.has(rate.coin))             return false;
    if (this.positions.size >= this.maxPositions)  return false;
    if (Math.abs(rate.annualisedRate) < this.minFundingRateApr) return false;
    // Single 8h payment * 3 periods/day must recover round-trip fees within a day
    // i.e. daily funding > round-trip fees: rate * 3 > ROUND_TRIP_FEE_PCT
    if (Math.abs(rate.currentRate) * 3 < ROUND_TRIP_FEE_PCT) return false;
    return true;
  }

  shouldClose(position: Position, currentRate: FundingRate): boolean {
    if (position.status !== 'open') return false;
    const heldMs  = Date.now() - position.openedAt.getTime();
    const rateLow = Math.abs(currentRate.annualisedRate) < this.closeThresholdApr;
    const flipped = Math.sign(currentRate.annualisedRate) !== Math.sign(position.fundingRateAtOpen);
    return heldMs >= this.minHoldMs && (rateLow || flipped);
  }

  // -- Main scan -------------------------------------------------------------

  async scan(): Promise<void> {
    this.stats.scans++;

    let rates: FundingRate[];
    try {
      rates = await this.client.getAllFundingRates(this.symbols);
    } catch (err) {
      this.emit('error', 'Failed to fetch funding rates', err as Error);
      return;
    }

    this.emit('ratesUpdated', rates);

    // 1. Check existing positions
    for (const [coin, position] of this.positions) {
      const currentRate = rates.find(r => r.coin === coin);
      if (!currentRate) continue;

      // Shadow funding: what we would earn per 8h on this position
      this.stats.shadowFundingEarned +=
        Math.abs(currentRate.currentRate) * this.positionSizeUsdt;

      if (this.shouldClose(position, currentRate)) {
        await this.closePosition(position);
      } else {
        await this.updateFundingIncome(position);
      }
    }

    // 2. Open new positions
    for (const rate of rates) {
      if (this.isViable(rate)) {
        this.emit('opportunityFound', rate);
        if (!this.dryRun) {
          await this.openPosition(rate);
        }
      }
    }
  }

  // -- Open ------------------------------------------------------------------

  async openPosition(rate: FundingRate): Promise<Position | null> {
    try {
      const spotPrice = await this.client.getSpotPrice(rate.spotSymbol);
      const quantity  = this.positionSizeUsdt / spotPrice;

      await this.client.setLeverage(rate.symbol, this.futuresLeverage);

      const [spotResult, futuresResult] = await Promise.allSettled([
        this.client.placeSpotMarketOrder(rate.spotSymbol, 'BUY', quantity),
        this.client.placeFuturesMarketOrder(rate.symbol, 'SELL', quantity, 'SHORT'),
      ]);

      if (spotResult.status === 'rejected' || futuresResult.status === 'rejected') {
        if (spotResult.status === 'fulfilled') {
          await this.client.placeSpotMarketOrder(rate.spotSymbol, 'SELL', quantity)
            .catch(() => undefined);
        }
        if (futuresResult.status === 'fulfilled') {
          await this.client.placeFuturesMarketOrder(rate.symbol, 'BUY', quantity, 'SHORT')
            .catch(() => undefined);
        }
        const errMsg = spotResult.status === 'rejected'
          ? (spotResult.reason as Error).message
          : (futuresResult as PromiseRejectedResult).reason instanceof Error
            ? ((futuresResult as PromiseRejectedResult).reason as Error).message
            : String((futuresResult as PromiseRejectedResult).reason);
        throw new Error(`Leg failure: ${errMsg}`);
      }

      const position: Position = {
        id:                randomUUID(),
        coin:              rate.coin,
        spotSymbol:        rate.spotSymbol,
        futuresSymbol:     rate.symbol,
        side:              'long-short',
        sizeUsdt:          this.positionSizeUsdt,
        spotQty:           spotResult.value.quantity,
        futuresQty:        futuresResult.value.quantity,
        spotEntryPrice:    spotResult.value.price,
        futuresEntryPrice: futuresResult.value.price,
        openedAt:          new Date(),
        status:            'open' as PositionStatus,
        fundingRateAtOpen: rate.annualisedRate,
        fundingCollected:  0,
        realisedPnl:       0,
      };

      this.positions.set(rate.coin, position);
      this.stats.positionsOpened++;
      this.emit('positionOpened', position);
      return position;

    } catch (err) {
      this.emit('error', `Failed to open position for ${rate.coin}`, err as Error);
      return null;
    }
  }

  // -- Close -----------------------------------------------------------------

  async closePosition(position: Position): Promise<void> {
    if (position.status !== 'open') return;
    position.status = 'closing';

    try {
      const [spotResult, futuresResult] = await Promise.allSettled([
        this.client.placeSpotMarketOrder(position.spotSymbol, 'SELL', position.spotQty),
        this.client.placeFuturesMarketOrder(position.futuresSymbol, 'BUY', position.futuresQty, 'SHORT'),
      ]);

      const spotClose    = spotResult.status    === 'fulfilled' ? spotResult.value.price    : position.spotEntryPrice;
      const futuresClose = futuresResult.status === 'fulfilled' ? futuresResult.value.price : position.futuresEntryPrice;

      const spotPnl     = (spotClose    - position.spotEntryPrice)    * position.spotQty;
      const futuresPnl  = (position.futuresEntryPrice - futuresClose) * position.futuresQty;
      const fees        = this.positionSizeUsdt * ROUND_TRIP_FEE_PCT;
      const realisedPnl = position.fundingCollected + spotPnl + futuresPnl - fees;

      position.status      = 'closed';
      position.closedAt    = new Date();
      position.realisedPnl = realisedPnl;

      this.positions.delete(position.coin);
      this.stats.positionsClosed++;
      this.stats.totalRealisedPnl += realisedPnl;
      this.emit('positionClosed', position);

    } catch (err) {
      position.status = 'open'; // revert so we retry next scan
      this.emit('error', `Failed to close position for ${position.coin}`, err as Error);
    }
  }

  // -- Funding income --------------------------------------------------------

  private async updateFundingIncome(position: Position): Promise<void> {
    try {
      const income = await this.client.getFundingIncome(position.futuresSymbol, position.openedAt);
      const delta  = income - position.fundingCollected;
      if (delta > 0) {
        position.fundingCollected      = income;
        this.stats.totalFundingEarned += delta;
        this.emit('fundingCollected', position, delta);
      }
    } catch { /* non-fatal — retry next scan */ }
  }

  // -- Accessors -------------------------------------------------------------

  getPositions(): Position[] {
    return [...this.positions.values()];
  }

  getPosition(coin: string): Position | undefined {
    return this.positions.get(coin);
  }
}
