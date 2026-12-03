import type { AlpacaAccount, AlpacaOrder, AlpacaPosition, EventOutcome } from "@mb/prediction-core/alpaca"
import { planId, type PositionPlanDoc } from "@mb/prediction-core/db"
import type { KalshiMarket } from "@mb/prediction-core/kalshi"
import type { FairValue, MarketDoc } from "@mb/prediction-core/markets"
import { parseTicker } from "@mb/prediction-core/markets"
import { toMarketDoc } from "../../src/market/markets"

/** Typed builders for the bot's domain objects, with realistic defaults (an NFL game two days out). */

export const HOUR = 3_600_000
export const DAY = 24 * HOUR

export const TICKER = "KXNFLGAME-26DEC07DALSEA-SEA"
export const OTHER = "KXNFLGAME-26DEC07DALSEA-DAL"

const dollars = (n: number | null) => (n === null ? "0.0000" : n.toFixed(4))

export type MarketFields = { bid?: number | null; ask?: number | null; bidSize?: number; askSize?: number; volume24h?: number; openInterest?: number; closeIn?: number; status?: string; result?: string; title?: string; settlement?: number | null }

/** A Kalshi market (`GET /markets`): Yes bid/ask in dollars, closing `closeIn` ms from now. */
export const kalshiMarket = (ticker = TICKER, f: MarketFields = {}, now = new Date()): KalshiMarket => {
  const { event } = parseTicker(ticker)
  const bid = f.bid === undefined ? 0.45 : f.bid
  const ask = f.ask === undefined ? 0.47 : f.ask
  const side = ticker.split("-").at(-1) ?? ticker
  return {
    ticker,
    event_ticker: event,
    market_type: "binary",
    title: f.title ?? `${side} wins`,
    yes_sub_title: side,
    no_sub_title: side,
    status: f.status ?? "active",
    result: f.result ?? "",
    open_time: new Date(now.getTime() - 5 * DAY).toISOString(),
    close_time: new Date(now.getTime() + (f.closeIn ?? 2 * DAY)).toISOString(),
    occurrence_datetime: new Date(now.getTime() + (f.closeIn ?? 2 * DAY) - 2 * DAY).toISOString(),
    can_close_early: true,
    yes_bid_dollars: dollars(bid),
    yes_ask_dollars: ask === null ? "1.0000" : ask.toFixed(4),
    no_bid_dollars: ask === null ? "0.0000" : (1 - ask).toFixed(4),
    no_ask_dollars: bid === null ? "1.0000" : (1 - bid).toFixed(4),
    yes_bid_size_fp: String(f.bidSize ?? 5_000),
    yes_ask_size_fp: String(f.askSize ?? 5_000),
    last_price_dollars: dollars(ask ?? bid),
    previous_price_dollars: dollars(bid),
    volume_fp: "100000.00",
    volume_24h_fp: String(f.volume24h ?? 25_000),
    open_interest_fp: String(f.openInterest ?? 50_000),
    rules_primary: `If ${side} wins the game, then the market resolves to Yes.`,
    ...(f.settlement !== undefined && f.settlement !== null ? { settlement_value_dollars: f.settlement.toFixed(4) } : {}),
  }
}

/** The universe document for a market: tradable, in sports, its quote fresh. */
export const marketDoc = (ticker = TICKER, f: MarketFields & Partial<MarketDoc> = {}, now = new Date()): MarketDoc => {
  const doc = toMarketDoc(kalshiMarket(ticker, f, now), { series: { category: "sports", tags: ["Football"], title: "NFL Game" }, event: { title: "Dallas vs Seattle", category: "sports" } }, now)
  const { bid: _b, ask: _a, bidSize: _bs, askSize: _as, volume24h: _v, openInterest: _oi, closeIn: _c, status: _s, result: _r, title: _t, settlement: _st, ...rest } = f
  return { ...doc, tradable: true, reason: null, ...rest }
}

export const fairValue = (p_yes: number, overrides: Partial<FairValue> = {}): FairValue => ({
  model: "sports",
  p_yes,
  confidence: 0.8,
  inputs: { book: "DraftKings", moneyline: "-150 / +130" },
  at: new Date(),
  ...overrides,
})

export const account = (overrides: Partial<AlpacaAccount> = {}): AlpacaAccount => ({
  status: "ACTIVE",
  currency: "USD",
  cash: "10000",
  equity: "10000",
  last_equity: "10000",
  buying_power: "20000",
  portfolio_value: "10000",
  trading_blocked: false,
  account_blocked: false,
  ...overrides,
})

export const position = (symbol: string, outcome: EventOutcome, qty: number, avg: number, overrides: Partial<AlpacaPosition> = {}): AlpacaPosition => ({
  symbol,
  exchange: "kalshi",
  asset_class: "event_contract",
  event_outcome: outcome,
  qty: String(qty),
  qty_available: String(qty),
  side: "long",
  avg_entry_price: String(avg),
  cost_basis: String(qty * avg),
  market_value: String(qty * avg),
  current_price: String(avg),
  ...overrides,
})

let orderSeq = 0
export const alpacaOrder = (overrides: Partial<AlpacaOrder> = {}): AlpacaOrder => {
  orderSeq += 1
  const now = new Date().toISOString()
  return {
    id: `order-${orderSeq}`,
    client_order_id: `pmb-core-${orderSeq}`,
    symbol: TICKER,
    asset_class: "event_contract",
    event_outcome: "yes",
    side: "buy",
    type: "limit",
    order_class: "simple",
    time_in_force: "ioc",
    qty: "10",
    filled_qty: "10",
    filled_avg_price: "0.47",
    limit_price: "0.47",
    status: "filled",
    created_at: now,
    submitted_at: now,
    filled_at: now,
    ...overrides,
  }
}

export const plan = (symbol = TICKER, outcome: EventOutcome = "yes", overrides: Partial<PositionPlanDoc> = {}): PositionPlanDoc => {
  const now = new Date()
  return {
    _id: planId(symbol, outcome),
    symbol,
    outcome,
    event_ticker: parseTicker(symbol).event,
    category: "sports",
    title: `${symbol} wins`,
    book: "core",
    model: "sports",
    decision_id: null,
    entry_probability: 0.6,
    probability: 0.6,
    entry_price: 0.47,
    take_profit: null,
    stop: null,
    thesis: "The books make it 60%.",
    close_time: new Date(now.getTime() + 2 * DAY),
    opened_at: now,
    updated_at: now,
    last_review_at: null,
    last_review_price: null,
    ...overrides,
  }
}
