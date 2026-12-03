import {
  BASE_INDEXES,
  type CollectionMap,
  type CommandDoc as CommandDocOf,
  type CycleKind,
  type EngineStatusBase,
  type EventDoc as EventDocOf,
  type IndexSpec,
  type SettingsDoc as SettingsDocOf,
} from "@mb/core/db"
import type { AlpacaAccount, AlpacaPosition, EventOutcome, PortfolioHistory } from "./alpaca"
import type { Command } from "./commands"
import type { CycleState, Decider, EngineEvent, EngineRunStatus, RiskCheck } from "./events"
import type { Category, FairValue, MarketDoc, ModelName } from "./markets"
import type { Settings } from "./settings"

export { utcDay } from "@mb/core/db"
export type { AgentEpisodeDoc, AgentNoteDoc, AgentWatchDoc } from "@mb/core/agent"
export type {
  AiCallDoc,
  AiTask,
  AuditDoc,
  CommandStatus,
  CycleKind,
  EngineStateDoc,
  IndexSpec,
  LeaseDoc,
  LoginAttemptDoc,
  NotificationDoc,
  TokenUsage,
  WebBanDoc,
} from "@mb/core/db"
export type { MarketDoc } from "./markets"

/**
 * MongoDB document types and indexes (database `predictionmarketbot`), shared by the engine (the
 * only writer of trading state) and the dashboard (reads everything; writes only commands' audit
 * entries, sign-ins, login rate limits and bans). The documents every bot keeps the same way come
 * from @mb/core/db.
 */

export const COLLECTIONS = {
  settings: "settings",
  engineState: "engine_state",
  lease: "engine_lease",
  events: "events",
  commands: "commands",
  audit: "audit_log",
  notifications: "notifications",
  wireItems: "wire_items",
  wireTriggers: "wire_triggers",
  aiCalls: "ai_calls",
  searchUsage: "search_usage",
  decisions: "decisions",
  orders: "orders",
  plans: "position_plans",
  settlements: "settlements",
  forecasts: "forecasts",
  markets: "markets",
  dailyStats: "daily_stats",
  cache: "cache",
  loginAttempts: "login_attempts",
  agentEpisodes: "agent_episodes",
  agentWatches: "agent_watches",
  agentNotes: "agent_notes",
  authUsers: "auth_users",
  authSessions: "auth_sessions",
  authAccounts: "auth_accounts",
  authVerifications: "auth_verifications",
  webBans: "web_bans",
} as const satisfies CollectionMap

export type SettingsDoc = SettingsDocOf<Settings>
export type EventDoc = EventDocOf<EngineEvent>
export type CommandDoc = CommandDocOf<Command>

/** One source of the engine's data and its health, in the heartbeat. */
export type FeedHealth = { state: "ok" | "degraded" | "down" | "disabled" | "unknown"; last_ok_at: Date | null; last_error: string | null; detail?: string | null }

/** The heartbeat (the engine's signed GET /v1/status, never stored). The bot's day is New York's. */
export type EngineStatusDoc = EngineStatusBase<EngineRunStatus, CycleState> & {
  broker: {
    rest: "ok" | "degraded" | "down" | "unknown"
    /** False until the bot's Alpaca keys are set: everything runs but trading. */
    configured: boolean
    last_ok_at: Date | null
    last_error: string | null
    trade_stream: FeedHealth
  }
  kalshi: FeedHealth & { markets: number; tradable: number; watched: number; last_universe_at: Date | null }
  /** The models' inputs: ESPN, The Odds API, Open-Meteo, NWS, Kraken, Yahoo. */
  feeds: Record<string, FeedHealth>
}

export type DecisionStatus = "executed" | "rejected" | "failed" | "noop"

export type DecisionAction = "buy" | "sell" | "adjust_exits" | "hold" | "cancel"

export type DecisionDoc = {
  _id: string
  trading_day: string
  created_at: Date
  symbol: string
  event_ticker: string
  category: Category
  title: string
  outcome: EventOutcome | null
  action: DecisionAction
  decider: Decider
  trigger_kind: CycleKind
  /** The model behind a core decision. */
  model: ModelName | null
  /** The decider's probability that the outcome happens (Yes for yes, No for no). */
  probability: number | null
  /** The market's price for the outcome when it decided. */
  market_price: number | null
  edge: number | null
  conviction: number | null
  rationale: string
  evidence: string[]
  wire_item_ids?: string[]
  agent_episode_id?: string
  status: DecisionStatus
  reason: string | null
  checks: RiskCheck[]
  price: number | null
  qty: number | null
  notional: number | null
  order_ids: string[]
}

export type OrderRole = "entry" | "exit" | "settlement"

export type OrderDoc = {
  _id: string
  client_order_id: string
  symbol: string
  outcome: EventOutcome
  side: "buy" | "sell"
  role: OrderRole
  time_in_force: string
  qty: number
  filled_qty: number
  filled_avg_price: number | null
  limit_price: number | null
  status: string
  created_at: Date
  submitted_at: Date | null
  filled_at: Date | null
  canceled_at: Date | null
  expires_at: Date | null
  trading_day: string
  decision_id: string | null
  decider: Decider | null
  /** Alpaca's reason for a rejection, verbatim. */
  reject_reason: string | null
  synced_at: Date
}

/** Who holds a position: the core's models or the agent. */
export type Book = "core" | "agent"

/** The live plan for one position (a market and an outcome). */
export type PositionPlanDoc = {
  _id: string // `${ticker}:${outcome}`
  symbol: string
  outcome: EventOutcome
  event_ticker: string
  category: Category
  title: string
  book: Book
  model: ModelName | null
  decision_id: string | null
  /** The decider's probability of the outcome at entry, and the latest. */
  entry_probability: number | null
  probability: number | null
  entry_price: number | null
  /** Sell when the outcome's bid reaches this (null: none). */
  take_profit: number | null
  /** Sell when the outcome's bid falls to this (null: hold to settlement). */
  stop: number | null
  thesis: string
  close_time: Date
  opened_at: Date
  updated_at: Date
  /** When the agent last reviewed it, and the outcome's price then (the move trigger counts from it). */
  last_review_at: Date | null
  last_review_price: number | null
}

export const planId = (symbol: string, outcome: EventOutcome) => `${symbol}:${outcome}`

/** A settled position: what it paid and what it made. */
export type SettlementDoc = {
  _id: string // `${ticker}:${outcome}`
  symbol: string
  outcome: EventOutcome
  event_ticker: string
  category: Category
  title: string
  book: Book
  model: ModelName | null
  result: "yes" | "no" | "void"
  won: boolean
  qty: number
  cost_usd: number
  fees_usd: number
  payout_usd: number
  pnl_usd: number
  settled_at: Date
  trading_day: string
  /** When Alpaca's cash caught up (its non-trade activity), if seen. */
  cash_reconciled_at: Date | null
}

/** A probability the bot acted on, and how it scored once the market resolved (§4.8). */
export type ForecastDoc = {
  _id: string
  symbol: string
  event_ticker: string
  category: Category
  source: ModelName
  decision_id: string | null
  p_yes: number
  /** The market's Yes midpoint when the forecast was made. */
  market_p_yes: number | null
  created_at: Date
  close_time: Date
  /** Set at resolution. */
  result: "yes" | "no" | "void" | null
  brier: number | null
  market_brier: number | null
  resolved_at: Date | null
}

export type DailyStatsDoc = {
  _id: string // New York day
  trading_day: string
  start_equity: number
  end_equity: number
  pnl: number
  pnl_pct: number
  total_return_pct: number
  orders_filled: number
  buys: number
  sells: number
  realized_pnl: number
  settled: number
  won: number
  lost: number
  fees: number
  by_category: Partial<Record<Category, { pnl: number; settled: number; won: number }>>
  by_book: Partial<Record<Book, { pnl: number; settled: number; won: number }>>
  best: { symbol: string; title: string; pnl: number } | null
  worst: { symbol: string; title: string; pnl: number } | null
  updated_at: Date
}

/**
 * Data the engine copies into MongoDB for the dashboard, which never calls Alpaca or Kalshi itself.
 * Keys: "alpaca:account" (AccountSnapshot), "alpaca:history:<range>" (PortfolioHistory),
 * "chart:<ticker>" (ChartBars), "calibration" (CalibrationTable), "feeds:<name>" (a model input).
 */
export type CacheDoc = { _id: string; data: unknown; fetched_at: Date; expires_at: Date }

/** A held position as the dashboard shows it: Alpaca's numbers, the market's terms and the plan. */
export type HeldPosition = {
  symbol: string
  outcome: EventOutcome
  qty: number
  avg_price: number
  cost_usd: number
  /** The outcome's bid (what selling now gets), else the midpoint. */
  mark: number | null
  value_usd: number | null
  unrealized_usd: number | null
  payout_usd: number
  title: string
  event_ticker: string
  category: Category
  close_time: string | null
  book: Book | null
  probability: number | null
  thesis: string | null
}

export type AccountSnapshot = { account: AlpacaAccount; positions: AlpacaPosition[]; held: HeldPosition[]; as_of: string }

export type HistoryRangeKey = "1D" | "1W" | "1M" | "1A"
export type CachedHistory = PortfolioHistory

/** A market's chart: the Yes midpoint over time (`t` ms, `p` dollars). */
export type ChartPoint = { t: number; p: number; v?: number }
export type ChartBars = { ranges: { "1D": ChartPoint[]; "1W": ChartPoint[]; ALL: ChartPoint[] }; as_of: string }

/** A model's fair value as stored on a market. */
export type { FairValue }

/** The shared indexes (@mb/core/db) and this bot's own. */
export const INDEXES: Partial<Record<(typeof COLLECTIONS)[keyof typeof COLLECTIONS], IndexSpec[]>> = {
  events: BASE_INDEXES.events,
  commands: BASE_INDEXES.commands,
  audit_log: BASE_INDEXES.audit_log,
  notifications: BASE_INDEXES.notifications,
  ai_calls: BASE_INDEXES.ai_calls,
  decisions: [{ key: { created_at: -1 } }, { key: { trading_day: 1 } }, { key: { symbol: 1, created_at: -1 } }, { key: { decider: 1, created_at: -1 } }],
  orders: [{ key: { trading_day: 1 } }, { key: { filled_at: -1 } }, { key: { status: 1 } }, { key: { symbol: 1 } }],
  settlements: [{ key: { settled_at: -1 } }, { key: { trading_day: 1 } }, { key: { category: 1 } }],
  forecasts: [{ key: { symbol: 1 } }, { key: { result: 1, close_time: 1 } }, { key: { source: 1, resolved_at: -1 } }],
  markets: [
    { key: { expires_at: 1 }, expireAfterSeconds: 0 },
    { key: { tradable: 1, volume_24h: -1 } },
    { key: { category: 1, close_time: 1 } },
    { key: { event_ticker: 1 } },
    { key: { entities: 1 } },
    { key: { "edge.edge": -1 } },
  ],
  cache: [{ key: { expires_at: 1 }, expireAfterSeconds: 0 }],
  wire_items: BASE_INDEXES.wire_items,
  wire_triggers: BASE_INDEXES.wire_triggers,
  login_attempts: BASE_INDEXES.login_attempts,
  agent_episodes: BASE_INDEXES.agent_episodes,
  agent_watches: BASE_INDEXES.agent_watches,
  agent_notes: BASE_INDEXES.agent_notes,
  auth_sessions: BASE_INDEXES.auth_sessions,
  auth_verifications: BASE_INDEXES.auth_verifications,
}

/** Markets don't need every field on every page: the universe list's projection. */
export const MARKET_LIST_FIELDS = {
  _id: 1,
  event_ticker: 1,
  category: 1,
  title: 1,
  yes_sub_title: 1,
  event_title: 1,
  close_time: 1,
  occurs_at: 1,
  yes_bid: 1,
  yes_ask: 1,
  last: 1,
  previous: 1,
  volume_24h: 1,
  open_interest: 1,
  tradable: 1,
  fair: 1,
  edge: 1,
  result: 1,
} as const satisfies Partial<Record<keyof MarketDoc, 1>>
