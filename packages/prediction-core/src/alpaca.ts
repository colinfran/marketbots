/**
 * Alpaca's paper Trading API and event-contract market data, as the prediction engine uses them.
 * Shapes from Alpaca's guide (2026-12-02) and a read-only probe of the bot's own paper account the
 * same night (docs/plans/PREDICTION.md §1). Numbers arrive as strings, as everywhere in Alpaca's
 * API. Fields we don't read are allowed and ignored; fields the docs don't promise are optional.
 */

/** The side of a binary market: an order on the same ticker buys or sells one of the two. */
export type EventOutcome = "yes" | "no"

/** Alpaca's asset classes; this bot trades only `event_contract`. */
export type AssetClass = "event_contract" | "us_equity" | "us_option" | "crypto" | (string & {})

export type AlpacaAccount = {
  status: string
  currency: string
  cash: string
  equity: string
  last_equity: string
  buying_power: string
  portfolio_value?: string
  long_market_value?: string
  position_market_value?: string
  accrued_fees?: string
  trading_blocked: boolean
  account_blocked: boolean
  trade_suspended_by_user?: boolean
  created_at?: string
}

export type AlpacaPosition = {
  asset_id?: string
  symbol: string
  exchange?: string
  asset_class: AssetClass
  /** Event contracts: which side is held. Yes and No positions are both `long`. */
  event_outcome?: EventOutcome | null
  qty: string
  qty_available?: string
  side: string
  avg_entry_price: string
  cost_basis: string
  market_value?: string | null
  current_price?: string | null
  lastday_price?: string | null
  unrealized_pl?: string | null
  unrealized_plpc?: string | null
  change_today?: string | null
}

export type TimeInForce = "day" | "gtc" | "ioc" | "fok" | "gtd"

export type AlpacaOrder = {
  id: string
  client_order_id: string
  symbol: string
  asset_class?: AssetClass
  event_outcome?: EventOutcome | null
  side: "buy" | "sell"
  type?: string
  order_type?: string
  order_class?: string
  time_in_force: string
  position_intent?: string | null
  qty: string | null
  filled_qty: string
  filled_avg_price: string | null
  limit_price: string | null
  status: string
  created_at: string
  submitted_at?: string | null
  updated_at?: string | null
  filled_at?: string | null
  canceled_at?: string | null
  expired_at?: string | null
  failed_at?: string | null
  expires_at?: string | null
}

/** A new event-contract order: a limit, whole contracts, the side by `event_outcome`. */
export type NewEventOrder = {
  symbol: string
  qty: string
  side: "buy" | "sell"
  type: "limit"
  limit_price: string
  time_in_force: TimeInForce
  event_outcome: EventOutcome
  client_order_id?: string
  /** gtd only. */
  expires_at?: string
}

/** A non-trade or trade activity (settlement payouts arrive as non-trade activities). */
export type AlpacaActivity = {
  id: string
  activity_type: string
  date?: string
  transaction_time?: string
  net_amount?: string
  symbol?: string
  qty?: string
  price?: string
  side?: string
  description?: string
  status?: string
}

/** `trade_updates` messages, if Alpaca sends them for event contracts. */
export type TradeUpdate = { event: string; order: AlpacaOrder; price?: string; qty?: string; position_qty?: string; timestamp?: string }

/** `GET /v1/event_contracts/latest/quotes`: both sides' best bid and ask, in dollars, with sizes. */
export type EventQuote = {
  /** Yes bid, Yes bid size, Yes ask, Yes ask size. */
  ybp: string
  ybs: string
  yap: string
  yas: string
  /** No bid, No bid size, No ask, No ask size. */
  nbp: string
  nbs: string
  nap: string
  nas: string
  t: string
  x: string
}

/** `GET /v1/event_contracts/contracts`: a market's terms, without prices. */
export type EventContract = {
  symbol: string
  event_symbol: string
  title: string
  subtitle?: string
  categories?: string[]
  tags?: string[]
  status: string
  exchange_status?: string
  exchange?: string
  contract_type?: string
  currency?: string
  open_ts?: string
  close_ts?: string
  expected_resolution_ts?: string
  can_close_early?: boolean
  result?: string
  rules_primary?: string
  rules_secondary?: string
  updated_at?: string
}

export type EventSeries = { symbol: string; title: string; categories?: string[]; tags?: string[]; volume?: string; exchange?: string; updated_at?: string }

export type EventEvent = { symbol: string; series_symbol: string; title: string; subtitle?: string; exchange?: string; updated_at?: string }

export type EventBar = { t: string; o: string; h: string; l: string; c: string; v: string; n?: number; vw?: string }

/** Alpaca's portfolio history (`GET /v2/account/portfolio/history`). */
export type PortfolioHistory = {
  timestamp: number[]
  equity: (number | null)[]
  profit_loss: (number | null)[]
  profit_loss_pct: (number | null)[]
  base_value: number
  timeframe: string
}

/** `GET /v2/clock`: the US stock market's session (Alpaca's paper simulator follows it, §1). */
export type AlpacaClock = { is_open: boolean; next_open: string; next_close: string; timestamp: string }

/** Alpaca's error body: `{ code: 40310000, message }`. */
export type AlpacaError = { code?: number; message?: string }
