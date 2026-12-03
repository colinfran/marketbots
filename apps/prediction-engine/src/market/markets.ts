import { isCombo, kNum, type KalshiMarket } from "@mb/prediction-core/kalshi"
import { type Category, categoryOf, type MarketDoc, parseTicker, type Quote, spreadOf, yesMid } from "@mb/prediction-core/markets"
import type { Settings } from "@mb/prediction-core/settings"

/**
 * Kalshi's markets as the bot's documents: the quote, the result once Kalshi has determined it, the
 * universe document and the universe's filters (docs/plans/PREDICTION.md §4.3). Pure: the universe
 * (./universe.ts) and the watch set (./quotes.ts) call these.
 */

const DAY_MS = 86_400_000
const MIN_MS = 60_000

/** A dollar price inside (0, 1), else null: Kalshi writes "0.0000" for no bid and "1.0000" for no ask. */
const price = (s: string | undefined) => {
  const n = kNum(s)
  return n !== null && n > 0 && n < 1 ? n : null
}

/** Kalshi's statuses for a market that trades. */
export const isOpenStatus = (status: string) => status === "active" || status === "open"

/** A market the bot may look at: binary, and not a combo (parlay). */
export const isPlainBinary = (k: Pick<KalshiMarket, "market_type" | "mve_collection_ticker" | "event_ticker">) => (k.market_type ?? "binary") === "binary" && !isCombo(k)

/** A Kalshi market's touch: the Yes side's best bid and ask, with sizes, and the last trade. */
export const quoteOfKalshi = (k: KalshiMarket, at = new Date()): Quote => ({
  yes_bid: price(k.yes_bid_dollars),
  yes_ask: price(k.yes_ask_dollars),
  yes_bid_size: kNum(k.yes_bid_size_fp),
  yes_ask_size: kNum(k.yes_ask_size_fp),
  last: price(k.last_price_dollars),
  at,
})

/** How a market resolved: yes, no, or void (a fair-price or split settlement), with what a Yes contract paid (null: unknown). */
export type MarketResult = { value: "yes" | "no" | "void"; yes_payout: number | null }

const DETERMINED = new Set(["determined", "finalized", "settled", "amended"])

/** The market's result once Kalshi has determined it, else null. */
export const kalshiResult = (k: Pick<KalshiMarket, "result" | "status" | "settlement_value_dollars">): MarketResult | null => {
  const r = (k.result ?? "").toLowerCase()
  if (r === "yes") return { value: "yes", yes_payout: 1 }
  if (r === "no") return { value: "no", yes_payout: 0 }
  const value = kNum(k.settlement_value_dollars)
  if (r === "void" || r === "scalar" || (DETERMINED.has(k.status) && value !== null)) {
    if (value !== null && value >= 0.9999) return { value: "yes", yes_payout: 1 }
    if (value !== null && value <= 0.0001 && r !== "void") return { value: "no", yes_payout: 0 }
    return { value: "void", yes_payout: value }
  }
  return null
}

/** What the universe knows about a market's series (from Kalshi's series list). */
export type SeriesInfo = { category: Category; tags: string[]; title: string }

/** What the universe knows about a market's event (from Kalshi's open events). */
export type EventInfo = { title: string; category: Category | null }

/** The market as a universe document, before its entities, filters and model are added. */
export const toMarketDoc = (k: KalshiMarket, info: { series?: SeriesInfo; event?: EventInfo }, now: Date): MarketDoc => {
  const q = quoteOfKalshi(k, now)
  const close = new Date(k.close_time)
  const closeOk = Number.isFinite(close.getTime())
  const occurs = k.occurrence_datetime ?? k.expected_expiration_time ?? null
  const result = kalshiResult(k)
  return {
    _id: k.ticker,
    event_ticker: k.event_ticker,
    series_ticker: parseTicker(k.event_ticker).series,
    category: info.series?.category ?? info.event?.category ?? "other",
    tags: info.series?.tags ?? [],
    title: k.title,
    yes_sub_title: k.yes_sub_title || null,
    no_sub_title: k.no_sub_title || null,
    event_title: info.event?.title ?? null,
    rules: k.rules_primary ? k.rules_primary.slice(0, 1_500) : null,
    open_time: k.open_time ? new Date(k.open_time) : null,
    close_time: closeOk ? close : now,
    occurs_at: occurs ? new Date(occurs) : null,
    status: k.status,
    can_close_early: k.can_close_early ?? false,
    yes_bid: q.yes_bid,
    yes_ask: q.yes_ask,
    yes_bid_size: q.yes_bid_size,
    yes_ask_size: q.yes_ask_size,
    last: q.last,
    previous: price(k.previous_price_dollars),
    volume_24h: kNum(k.volume_24h_fp) ?? 0,
    open_interest: kNum(k.open_interest_fp) ?? 0,
    entities: [],
    tradable: false,
    reason: null,
    fair: null,
    edge: null,
    result: result ? { value: result.value, at: now } : null,
    quote_at: now,
    updated_at: now,
    expires_at: new Date((closeOk ? close : now).getTime() + 7 * DAY_MS),
  }
}

const cents = (p: number) => `${Math.round(p * 1000) / 10}¢`

/**
 * Why a market fails the universe's filters (§4.3), or null when the bot may trade it: a category
 * it trades, a series Alpaca lists (unknown without the broker's list), 15 minutes to 60 days from
 * the close, a two-sided book no wider than `risk.max_spread`, a Yes price inside the price range,
 * and enough trading (24-hour volume or open interest).
 */
export const untradableReason = (m: MarketDoc, s: Settings, alpacaSeries: ReadonlySet<string> | null, now: Date): string | null => {
  const r = s.risk
  const u = s.universe
  if (!isOpenStatus(m.status)) return `not open (${m.status})`
  if (!u.categories.includes(m.category)) return `${m.category} is not a category the bot trades`
  if (alpacaSeries && !alpacaSeries.has(m.series_ticker)) return "not listed on Alpaca"
  const minutes = (m.close_time.getTime() - now.getTime()) / MIN_MS
  if (minutes < r.min_minutes_to_close) return `closes in ${Math.max(0, Math.round(minutes))} min (minimum ${r.min_minutes_to_close})`
  if (minutes > r.max_days_to_close * 1_440) return `closes in ${Math.round(minutes / 1_440)} days (maximum ${r.max_days_to_close})`
  const spread = spreadOf(m)
  if (spread === null) return "one-sided book"
  if (spread > r.max_spread + 1e-9) return `spread ${cents(spread)} wider than ${cents(r.max_spread)}`
  const mid = yesMid(m)
  if (mid === null || mid < r.min_price - 1e-9 || mid > r.max_price + 1e-9) return `Yes at ${mid === null ? "?" : cents(mid)}, outside ${cents(r.min_price)}–${cents(r.max_price)}`
  if (m.volume_24h < u.min_volume_24h && m.open_interest < u.min_open_interest) return `thin: ${Math.round(m.volume_24h)} traded in 24 h, ${Math.round(m.open_interest)} open`
  return null
}

/** A category from Kalshi's name (series or event), for the universe's maps. */
export const kalshiCategory = (name: string | null | undefined): Category => categoryOf(name)
