/**
 * Kalshi's public market data (https://api.elections.kalshi.com/trade-api/v2, no key), the shapes
 * the bot reads: the market list, order books, candles and series. Prices are dollar strings with
 * up to four decimals (`yes_bid_dollars: "0.4600"`), sizes fractional strings (`_fp`). Probed
 * 2026-12-02 (docs/plans/PREDICTION.md §2).
 */

export type KalshiMarket = {
  ticker: string
  event_ticker: string
  market_type: string
  title: string
  yes_sub_title?: string
  no_sub_title?: string
  status: string
  result?: string
  open_time?: string
  close_time: string
  expected_expiration_time?: string
  latest_expiration_time?: string
  occurrence_datetime?: string
  can_close_early?: boolean
  early_close_condition?: string
  yes_bid_dollars?: string
  yes_ask_dollars?: string
  no_bid_dollars?: string
  no_ask_dollars?: string
  yes_bid_size_fp?: string
  yes_ask_size_fp?: string
  last_price_dollars?: string
  previous_price_dollars?: string
  volume_fp?: string
  volume_24h_fp?: string
  open_interest_fp?: string
  rules_primary?: string
  rules_secondary?: string
  strike_type?: string
  floor_strike?: number
  cap_strike?: number
  custom_strike?: Record<string, unknown>
  mve_collection_ticker?: string
  settlement_value_dollars?: string
  expiration_value?: string
  updated_time?: string
}

export type KalshiSeries = {
  ticker: string
  title: string
  category: string
  tags?: string[] | null
  frequency?: string
  settlement_sources?: { name: string; url?: string }[] | null
}

export type KalshiEvent = {
  event_ticker: string
  series_ticker: string
  title: string
  sub_title?: string
  category?: string
  mutually_exclusive?: boolean
  markets?: KalshiMarket[]
}

/** `GET /markets/{ticker}/orderbook`: bids for each side, best last; a Yes ask is 1 − the best No bid. */
export type KalshiOrderbook = { orderbook_fp: { yes_dollars?: [string, string][] | null; no_dollars?: [string, string][] | null } }

export type KalshiCandle = {
  end_period_ts: number
  volume_fp?: string
  open_interest_fp?: string
  price?: { open_dollars?: string; high_dollars?: string; low_dollars?: string; close_dollars?: string; mean_dollars?: string }
  yes_bid?: { close_dollars?: string }
  yes_ask?: { close_dollars?: string }
}

/** A dollar or size string as a number; null for empty or invalid. */
export const kNum = (s: string | number | null | undefined): number | null => {
  if (s === null || s === undefined || s === "") return null
  const n = typeof s === "number" ? s : Number(s)
  return Number.isFinite(n) ? n : null
}

/** A market Kalshi built from other markets' legs (a combo or parlay): the bot never trades them. */
export const isCombo = (m: Pick<KalshiMarket, "mve_collection_ticker" | "event_ticker">) => Boolean(m.mve_collection_ticker) || m.event_ticker.startsWith("KXMVE")

/** One side of an order book as levels, best first: `[price, size]`. */
export type BookLevel = { price: number; size: number }

/** Kalshi's book as both sides' bids and asks, best first. */
export type Book = { yes_bids: BookLevel[]; yes_asks: BookLevel[]; at: Date }

export const bookFromKalshi = (ob: KalshiOrderbook, at = new Date()): Book => {
  const side = (rows: [string, string][] | null | undefined) =>
    (rows ?? [])
      .map(([p, s]) => ({ price: Number(p), size: Number(s) }))
      .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0)
      .sort((a, b) => b.price - a.price)
  const yesBids = side(ob.orderbook_fp.yes_dollars)
  const noBids = side(ob.orderbook_fp.no_dollars)
  return { yes_bids: yesBids, yes_asks: noBids.map((l) => ({ price: round4(1 - l.price), size: l.size })).sort((a, b) => a.price - b.price), at }
}

const round4 = (n: number) => Math.round(n * 10_000) / 10_000

/**
 * Contracts available at or better than `limit` when buying `outcome`: for Yes, the Yes asks at or
 * below it; for No, the Yes bids at or above 1 − limit (a No ask is 1 − a Yes bid).
 */
export const sizeAtOrBetter = (book: Book, outcome: "yes" | "no", limit: number): number => {
  if (outcome === "yes") return book.yes_asks.filter((l) => l.price <= limit + 1e-9).reduce((s, l) => s + l.size, 0)
  return book.yes_bids.filter((l) => 1 - l.price <= limit + 1e-9).reduce((s, l) => s + l.size, 0)
}
