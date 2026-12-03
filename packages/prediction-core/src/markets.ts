import type { EventOutcome } from "./alpaca"

/**
 * Markets as the bot sees them: categories, the universe document, quotes and the costs of a trade.
 *
 * A market (Kalshi's "market", Alpaca's "contract") is one Yes/No question with a ticker such as
 * `KXNFLGAME-26DEC03KCLAR-LAR`: series `KXNFLGAME`, event `KXNFLGAME-26DEC03KCLAR`. Its Yes price is
 * the market's probability, in dollars from 0.01 to 0.99; a No contract costs 1 − the Yes price.
 * Winning contracts pay $1.00, losing ones nothing.
 */

export type { EventOutcome } from "./alpaca"

export const OUTCOMES = ["yes", "no"] as const satisfies readonly EventOutcome[]

/** $0.01 Kalshi + $0.01 Alpaca per contract per side (Alpaca's FAQ). Always counted, whatever paper charges. */
export const FEE_PER_CONTRACT = 0.02

/** The bot's categories; Kalshi's own names map onto them (categoryOf). */
export const CATEGORIES = [
  "sports",
  "politics",
  "elections",
  "economics",
  "weather",
  "entertainment",
  "crypto",
  "financials",
  "commodities",
  "science",
  "mentions",
  "world",
  "companies",
  "health",
  "other",
] as const
export type Category = (typeof CATEGORIES)[number]

export const CATEGORY_LABEL: Record<Category, string> = {
  sports: "Sports",
  politics: "Politics",
  elections: "Elections",
  economics: "Economics",
  weather: "Weather",
  entertainment: "Entertainment",
  crypto: "Crypto",
  financials: "Financials",
  commodities: "Commodities",
  science: "Science & tech",
  mentions: "Mentions",
  world: "World",
  companies: "Companies",
  health: "Health",
  other: "Other",
}

const KALSHI_CATEGORY: Record<string, Category> = {
  sports: "sports",
  politics: "politics",
  elections: "elections",
  economics: "economics",
  "climate and weather": "weather",
  entertainment: "entertainment",
  crypto: "crypto",
  financials: "financials",
  commodities: "commodities",
  "science and technology": "science",
  mentions: "mentions",
  world: "world",
  companies: "companies",
  health: "health",
}

/** Kalshi's (or Alpaca's) category name as the bot's. */
export const categoryOf = (name: string | null | undefined): Category => KALSHI_CATEGORY[(name ?? "").trim().toLowerCase()] ?? "other"

/** A Kalshi ticker: letters, digits, dots, dashes and underscores. */
export const MARKET_TICKER_PATTERN = /^[A-Z0-9][A-Z0-9._-]{1,79}$/

/** `KXNFLGAME-26DEC03KCLAR-LAR` → series `KXNFLGAME`, event `KXNFLGAME-26DEC03KCLAR`. */
export const parseTicker = (ticker: string): { series: string; event: string; market: string } => {
  const parts = ticker.split("-")
  const series = parts[0] ?? ticker
  const event = parts.length >= 3 ? parts.slice(0, -1).join("-") : ticker
  return { series, event, market: ticker }
}

/** A market's prices: the Yes side's best bid and ask (a No contract's ask is 1 − the Yes bid). */
export type Quote = {
  yes_bid: number | null
  yes_ask: number | null
  yes_bid_size: number | null
  yes_ask_size: number | null
  last: number | null
  at: Date
}

/** What buying one contract of `outcome` costs at the touch, before fees; null without a seller. */
export const buyPrice = (q: Pick<Quote, "yes_bid" | "yes_ask">, outcome: EventOutcome): number | null =>
  outcome === "yes" ? (q.yes_ask && q.yes_ask > 0 && q.yes_ask < 1 ? q.yes_ask : null) : q.yes_bid && q.yes_bid > 0 && q.yes_bid < 1 ? round4(1 - q.yes_bid) : null

/** What selling one contract of `outcome` gets at the touch, before fees; null without a buyer. */
export const sellPrice = (q: Pick<Quote, "yes_bid" | "yes_ask">, outcome: EventOutcome): number | null =>
  outcome === "yes" ? (q.yes_bid && q.yes_bid > 0 && q.yes_bid < 1 ? q.yes_bid : null) : q.yes_ask && q.yes_ask > 0 && q.yes_ask < 1 ? round4(1 - q.yes_ask) : null

/** The Yes midpoint (the market's probability), or the one side there is, or the last trade. */
export const yesMid = (q: Pick<Quote, "yes_bid" | "yes_ask" | "last">): number | null => {
  const b = q.yes_bid && q.yes_bid > 0 ? q.yes_bid : null
  const a = q.yes_ask && q.yes_ask < 1 ? q.yes_ask : null
  if (b !== null && a !== null) return round4((a + b) / 2)
  return a ?? b ?? q.last ?? null
}

/** The width of the Yes book, in dollars; null if either side is missing. */
export const spreadOf = (q: Pick<Quote, "yes_bid" | "yes_ask">): number | null =>
  q.yes_bid && q.yes_ask && q.yes_bid > 0 && q.yes_ask < 1 ? round4(q.yes_ask - q.yes_bid) : null

/** The probability of `outcome` given the probability of Yes. */
export const outcomeProb = (pYes: number, outcome: EventOutcome) => (outcome === "yes" ? pYes : 1 - pYes)

/** A held contract's value at the bid it could be sold for (its mark), else the midpoint. */
export const markOf = (q: Pick<Quote, "yes_bid" | "yes_ask" | "last">, outcome: EventOutcome): number | null => {
  const s = sellPrice(q, outcome)
  if (s !== null) return s
  const m = yesMid(q)
  return m === null ? null : outcomeProb(m, outcome)
}

export const round4 = (n: number) => Math.round(n * 10_000) / 10_000
export const round2 = (n: number) => Math.round(n * 100) / 100

/** Rounds a limit price to whole cents inside Alpaca's 0.01–0.99, toward the side that keeps the edge. */
export const limitCents = (price: number, toward: "down" | "up"): number => {
  const c = toward === "down" ? Math.floor(price * 100 + 1e-9) : Math.ceil(price * 100 - 1e-9)
  return Math.min(99, Math.max(1, c)) / 100
}

/** Which model priced a market (or the agent, for its own probability). */
export const MODELS = ["sports", "weather", "levels", "agent"] as const
export type ModelName = (typeof MODELS)[number]

export const MODEL_LABEL: Record<ModelName, string> = {
  sports: "Sportsbook consensus",
  weather: "Weather ensemble",
  levels: "Volatility model",
  agent: "The agent",
}

/** A model's view of one market. */
export type FairValue = {
  model: ModelName
  /** Probability that the market resolves Yes. */
  p_yes: number
  /** 0–1: how much the model trusts its own number (mapping, data age, agreement of sources). */
  confidence: number
  /** What it was computed from, for the dashboard and the agent (short, human-readable). */
  inputs: Record<string, string | number | null>
  at: Date
}

/**
 * The universe document (collection `markets`): one Kalshi market the bot may trade or tracks, its
 * latest prices and, where a model covers it, the model's fair value and the best edge.
 */
export type MarketDoc = {
  _id: string // ticker
  event_ticker: string
  series_ticker: string
  category: Category
  tags: string[]
  title: string
  yes_sub_title: string | null
  no_sub_title: string | null
  /** The event's title, when known (e.g. "Kansas City at Los Angeles R"). */
  event_title: string | null
  rules: string | null
  open_time: Date | null
  close_time: Date
  /** When the outcome is expected to be known (the game's start, the release time…). */
  occurs_at: Date | null
  status: string
  can_close_early: boolean
  yes_bid: number | null
  yes_ask: number | null
  yes_bid_size: number | null
  yes_ask_size: number | null
  last: number | null
  previous: number | null
  volume_24h: number
  open_interest: number
  /** Entities named by the market (the news engine's symbols). */
  entities: string[]
  /** Passes the universe's filters (tradable); false: tracked only (held, watched or a model input). */
  tradable: boolean
  /** Why not tradable, when it isn't. */
  reason: string | null
  fair: FairValue | null
  /** The better side's edge after the spread and fees, from `fair`; null without a model. */
  edge: { outcome: EventOutcome; edge: number; price: number } | null
  /** Set once Kalshi has settled it. */
  result: { value: "yes" | "no" | "void"; at: Date } | null
  quote_at: Date | null
  updated_at: Date
  /** TTL: a week after the close. */
  expires_at: Date
}

/** Entity keys: `team:<league>:<code>`, `person:<slug>`, `city:<code>`, `asset:<code>`, `org:<slug>`, `topic:<slug>`. */
export const ENTITY_KINDS = ["team", "person", "city", "asset", "org", "topic"] as const
export type EntityKind = (typeof ENTITY_KINDS)[number]

export const slug = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")

export const entityKey = (kind: EntityKind, ...parts: string[]) => `${kind}:${parts.map((p) => slug(p)).join(":")}`
