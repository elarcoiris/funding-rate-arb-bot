/**
 * types.ts - Shared types for the funding rate arbitrage bot
 *
 * Strategy: delta-neutral funding rate arbitrage
 *
 *   When perpetual futures funding rates are high and positive:
 *     Longs pay shorts every 8 hours.
 *     We go LONG spot + SHORT futures on the same coin.
 *     Price exposure cancels out (delta-neutral).
 *     We collect the funding payment every 8h as pure yield.
 *
 *   When funding rates are high and negative:
 *     Shorts pay longs every 8 hours.
 *     We go SHORT spot (sell) + LONG futures.
 *     Again delta-neutral, collecting from the other side.
 *
 *   Risks:
 *     Basis risk      - spot/futures prices diverge temporarily
 *     Liquidation     - futures margin called before funding pays
 *     Rate risk       - funding rate drops or flips sign
 *     Execution risk  - legs fill at different prices
 */

// -- Funding rate data -------------------------------------------------------

export interface FundingRate {
  symbol:          string;   // futures symbol e.g. 'BTCUSDT'
  spotSymbol:      string;   // spot symbol e.g. 'BTCUSDT'
  coin:            string;   // e.g. 'BTC'
  currentRate:     number;   // current 8h rate e.g. 0.0001 = 0.01%
  predictedRate:   number;   // predicted next rate
  annualisedRate:  number;   // currentRate * 3 * 365
  nextFundingTime: Date;
  intervalHours:   number;   // always 8 on Binance perps
  fetchedAt:       Date;
}

// -- Position ----------------------------------------------------------------

export type PositionSide   = 'long-short';
export type PositionStatus = 'open' | 'closing' | 'closed';

export interface Position {
  id:                string;
  coin:              string;
  spotSymbol:        string;
  futuresSymbol:     string;
  side:              PositionSide;
  sizeUsdt:          number;
  spotQty:           number;
  futuresQty:        number;
  spotEntryPrice:    number;
  futuresEntryPrice: number;
  openedAt:          Date;
  closedAt?:         Date;
  status:            PositionStatus;
  fundingRateAtOpen: number;
  fundingCollected:  number;
  realisedPnl:       number;
}

// -- Orders ------------------------------------------------------------------

export type OrderSide   = 'BUY' | 'SELL';
export type OrderStatus = 'NEW' | 'FILLED' | 'CANCELED' | 'EXPIRED' | 'REJECTED';

export interface SpotOrder {
  orderId:  string;
  symbol:   string;
  side:     OrderSide;
  quantity: number;
  price:    number;
  status:   OrderStatus;
}

export interface FuturesOrder {
  orderId:      string;
  symbol:       string;
  side:         OrderSide;
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  quantity:     number;
  price:        number;
  status:       OrderStatus;
}

// -- Stats -------------------------------------------------------------------

export interface BotStats {
  scans:               number;
  positionsOpened:     number;
  positionsClosed:     number;
  totalFundingEarned:  number;
  totalRealisedPnl:    number;
  shadowFundingEarned: number;
}

// -- Config ------------------------------------------------------------------

export interface BotConfig {
  apiKey:             string;
  apiSecret:          string;
  symbols:            string[];
  minFundingRateApr:  number;
  closeThresholdApr:  number;
  positionSizeUsdt:   number;
  maxPositions:       number;
  futuresLeverage:    number;
  pollIntervalMs:     number;
  minHoldMs:          number;
  dryRun:             boolean;
}
