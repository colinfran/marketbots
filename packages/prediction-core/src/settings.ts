import {
  agentSettingsBase,
  applySettingsPatch as sharedApplySettingsPatch,
  type DeepPartial,
  int,
  pct,
  refineWireThresholds,
  type SettingsValidation as SettingsValidationOf,
  upgradeStoredSettings,
  wireSettingsBase,
} from "@mb/core/settings"
import { z } from "zod"
import { CATEGORIES } from "./markets"

export { diffSettings, mergeSettings, MODEL_ID_PATTERN } from "@mb/core/settings"

/**
 * Runtime settings: every risk limit, edge threshold, model switch and the agent. They live in
 * MongoDB, change only from the dashboard's Admin page (audited `settings.update` commands), and
 * are validated with this schema by the dashboard and the engine. The AI never sees a way to change
 * them. Bounds are wide but finite. Defaults are the owner's "risky" profile (docs/plans/PREDICTION.md
 * §4.6): half Kelly, 10% of equity per market, 20% per event.
 */

const wireBase = wireSettingsBase.shape

const price = (min: number, max: number) => z.number().min(min).max(max)

export const riskSettingsSchema = z.object({
  /** Multiplies the Kelly stake: 1 = full Kelly, 0.5 = half (risky), 0.25 = the usual cautious choice. */
  kelly_fraction: z.number().min(0.05).max(1),
  /** Most of equity one market's position may cost, %. */
  max_position_pct: pct(0.5, 50),
  /** Most of equity all markets of one event may cost (a game's winner, spread and total), %. */
  max_event_pct: pct(0.5, 80),
  /** Most of equity one category may cost, %. */
  max_category_pct: pct(1, 100),
  max_open_positions: int(1, 300),
  /** % of equity always kept in cash. Event contracts are cash only. */
  cash_reserve_pct: pct(0, 90),
  /** The New York day's P&L at or below −X% stops new entries for the rest of the day. */
  max_daily_loss_pct: pct(0.5, 80),
  /** Never take more than this % of the contracts Kalshi's book shows at the order's price (paper fills ignore depth). */
  max_book_take_pct: pct(1, 100),
  /** A Yes or No price outside this range is never bought. */
  min_price: price(0.01, 0.5),
  max_price: price(0.5, 0.99),
  /** Widest Yes spread a market may have for an entry, in dollars. */
  max_spread: price(0.01, 0.5),
  /** Entries only: time left before the market closes. */
  min_minutes_to_close: int(1, 1_440),
  max_days_to_close: int(1, 730),
  /** Alpaca's quote must agree with Kalshi's within this many dollars, or the order waits. */
  quote_tolerance: price(0.005, 0.2),
  /** Smallest order worth sending, in dollars. */
  min_order_usd: z.number().min(1).max(1_000),
  /** Most orders (entries and exits) per New York day. */
  max_orders_per_day: int(1, 2_000),
  /** No re-entry into a market within X minutes of leaving it. */
  reentry_cooldown_minutes: z.number().min(0).max(10_080),
  /**
   * Send orders only while Alpaca's clock says the US stock market is open. On 2026-12-03 Alpaca's
   * paper simulator left every event-contract order pending (and rejected ioc/fok) at 3–4 am New
   * York time, even on the busiest market: it seems to work them in the stock market's hours only.
   */
  alpaca_hours_only: z.boolean(),
})

/** Edges after the spread and fees, in dollars per contract (0.04 = 4¢ on a $1 payout). */
export const edgeSettingsSchema = z.object({
  /** The edge core's minimum. */
  core_min: price(0.005, 0.5),
  /** The agent's minimum, against its own probability. */
  agent_min: price(0.005, 0.5),
  /** A model edge above this goes to the agent for a check instead of straight to an order. */
  review_above: price(0.05, 0.9),
})

/**
 * The cut-loss rule (both books): a position whose market has all but ruled it out is sold for what's
 * left rather than held to $0. All four must hold on Kalshi's quote and again on Alpaca's bid, the
 * price the sale gets. The owner's rule since 2026-12-08: on Dec 3–7 it would have come out about
 * $4,800 ahead of holding, selling one later winner (−$85); see docs/PREDICTION.md, "Held to
 * settlement, unless lost".
 */
export const exitSettingsSchema = z.object({
  cut_losses: z.boolean(),
  /** The side held is bid at or below this ($): the market gives it this chance or less. */
  max_bid: price(0.02, 0.5),
  /** …and at or below this share of what it cost (0.5: it has lost half its value or more). */
  max_share_of_cost: z.number().min(0.05).max(1),
  /** …and the sale recovers at least this per contract after the fee ($): below it, holding costs nothing more. */
  min_recovery: price(0.005, 0.5),
  /** …all of it for this many minutes in a row: a gap in the book for a moment isn't a verdict. */
  confirm_minutes: int(0, 120),
})

/** The rule-based edge core (§4.4). */
/** The models the edge core can trade on (the agent's probabilities are its own). */
export const CORE_MODELS = ["sports", "weather", "levels"] as const

export const coreSettingsSchema = z.object({
  enabled: z.boolean(),
  /**
   * The models the core trades on. A model left out still prices markets (the dashboard, the agent's
   * tools, its large edges go to the agent), and its edges are recorded as forecasts without trading,
   * so its score against the market builds up before it's trusted with money.
   */
  models: z.array(z.enum(CORE_MODELS)).max(CORE_MODELS.length),
  /** A model's own confidence (0–1) needed for the core to act on it. */
  min_confidence: z.number().min(0).max(1),
  /** Most positions the core holds at once. */
  max_positions: int(0, 300),
  /** A model whose last `skill_window` resolved forecasts score worse than the market stops opening positions. */
  skill_gate: z.boolean(),
  skill_window: int(20, 2_000),
  /** The gate applies only once a model has this many resolved forecasts. */
  skill_min_forecasts: int(10, 2_000),
})

export const SPORTS_LEAGUES = ["nfl", "ncaaf", "nba", "ncaab", "wncaab", "nhl", "mlb", "epl", "laliga", "seriea", "bundesliga", "ligue1", "mls", "ucl", "ligamx"] as const
export type SportsLeague = (typeof SPORTS_LEAGUES)[number]

export const modelsSettingsSchema = z.object({
  sports: z.object({
    enabled: z.boolean(),
    /** New entries once a game has started. Exits are always allowed. */
    in_play_entries: z.boolean(),
    leagues: z.array(z.enum(SPORTS_LEAGUES)).max(SPORTS_LEAGUES.length),
    /** Spread and total markets (normal approximation around the book's line): lower confidence than winners. */
    spreads_and_totals: z.boolean(),
    /** The Odds API credits the bot may spend in a day (the free plan has 500 a month). */
    odds_api_daily_credits: int(0, 1_000),
  }),
  weather: z.object({
    enabled: z.boolean(),
    /** The ensemble's kernel width floor, °F, before the station's own error is learned. */
    min_kernel_sd: z.number().min(0.3).max(10),
  }),
  levels: z.object({
    enabled: z.boolean(),
    /** Annualized volatility never assumed below this, % (crypto). */
    crypto_vol_floor_pct: pct(5, 300),
    /** Annualized volatility never assumed below this, % (indices and commodities). */
    index_vol_floor_pct: pct(2, 200),
    /**
     * The core trades the S&P 500 and Nasdaq-100 markets on this model. Off (the owner's call,
     * 2026-12-09), it records their forecasts to be scored first, like a model left out of
     * `core.models`, while crypto trades on: Dec 3–7 it won 3 of 26 index positions (−$17,795 held
     * to settlement) and 24 of 41 crypto ones (+$7,504).
     */
    index_entries: z.boolean(),
  }),
})

export const universeSettingsSchema = z.object({
  /** Categories the bot trades. Mentions: the agent only. Combos (parlays) are never traded. */
  categories: z.array(z.enum(CATEGORIES)).max(CATEGORIES.length),
  /** A market needs this many contracts traded in 24 h, or `min_open_interest` open, to be tradable. */
  min_volume_24h: int(0, 10_000_000),
  min_open_interest: int(0, 100_000_000),
  /** How often the open-market list is read from Kalshi, minutes. */
  refresh_minutes: int(2, 120),
  /** Markets whose quotes are polled every 15 s (held, ordered and watched ones always are). */
  watch_size: int(50, 2_000),
})

/**
 * Nothing wakes the agent about a held market (its moves, its close): positions are held until they
 * settle (2026-12-03), so `trigger_move` and `close_warning_hours` went, like `edge.exit`.
 */
export const scheduleSettingsSchema = z.object({
  /** Hours between digests of busy markets no model covers (0: none). */
  digest_hours: z.number().min(0).max(48),
})

/** The news engine ("wire"); an entry's matching move is a market's price move. */
export const wireSettingsSchema = z.object({
  mode: wireBase.mode,
  thresholds: wireBase.thresholds,
  entry_confirmation: wireBase.entry_confirmation,
  unexplained_move_entries: wireBase.unexplained_move_entries,
  trigger_max_age_minutes: wireBase.trigger_max_age_minutes,
  symbol_cooldown_minutes: wireBase.symbol_cooldown_minutes,
  max_event_cycles_per_hour: wireBase.max_event_cycles_per_hour,
  max_event_cycles_per_day: wireBase.max_event_cycles_per_day,
  anomaly: wireBase.anomaly,
  disabled_sources: wireBase.disabled_sources,
  retention_days: wireBase.retention_days,
  odds_swing_pts: wireBase.odds_swing_pts,
  summaries: wireBase.summaries,
})

export const settingsSchema = z
  .object({
    account: z.object({
      /** The paper account's starting balance; total return is measured against it. */
      starting_capital: z.number().min(100).max(10_000_000),
    }),
    risk: riskSettingsSchema,
    edge: edgeSettingsSchema,
    exit: exitSettingsSchema,
    core: coreSettingsSchema,
    models: modelsSettingsSchema,
    universe: universeSettingsSchema,
    schedule: scheduleSettingsSchema,
    wire: wireSettingsSchema,
    /** The agent (docs/plans/LOCAL-AI.md §8), the same runtime as the other bots. */
    agent: agentSettingsBase,
  })
  .superRefine((s, ctx) => {
    const issue = (path: string[], message: string) => ctx.addIssue({ code: "custom", path, message })
    refineWireThresholds(s, ctx)
    if (s.risk.min_price >= s.risk.max_price) issue(["risk", "min_price"], "min_price must be below max_price")
    if (s.risk.max_position_pct > s.risk.max_event_pct) issue(["risk", "max_position_pct"], "max_position_pct can't exceed max_event_pct")
    if (s.risk.max_event_pct > s.risk.max_category_pct) issue(["risk", "max_event_pct"], "max_event_pct can't exceed max_category_pct")
    if (s.edge.review_above <= s.edge.core_min) issue(["edge", "review_above"], "review_above must be above core_min")
    if (s.core.skill_min_forecasts > s.core.skill_window) issue(["core", "skill_min_forecasts"], "skill_min_forecasts can't exceed skill_window")
    if (new Set(s.universe.categories).size !== s.universe.categories.length) issue(["universe", "categories"], "duplicate categories")
    if (new Set(s.models.sports.leagues).size !== s.models.sports.leagues.length) issue(["models", "sports", "leagues"], "duplicate leagues")
    if (new Set(s.core.models).size !== s.core.models.length) issue(["core", "models"], "duplicate models")
  })

export type Settings = z.infer<typeof settingsSchema>
export type RiskSettings = Settings["risk"]
export type EdgeSettings = Settings["edge"]
export type ExitSettings = Settings["exit"]

export const DEFAULT_SETTINGS: Settings = {
  account: { starting_capital: 10_000 },
  risk: {
    kelly_fraction: 0.5,
    max_position_pct: 10,
    max_event_pct: 20,
    max_category_pct: 60,
    max_open_positions: 60,
    cash_reserve_pct: 5,
    max_daily_loss_pct: 20,
    max_book_take_pct: 50,
    min_price: 0.04,
    max_price: 0.96,
    max_spread: 0.06,
    min_minutes_to_close: 15,
    max_days_to_close: 60,
    quote_tolerance: 0.02,
    min_order_usd: 5,
    max_orders_per_day: 200,
    reentry_cooldown_minutes: 60,
    alpaca_hours_only: true,
  },
  edge: { core_min: 0.04, agent_min: 0.05, review_above: 0.15 },
  exit: { cut_losses: true, max_bid: 0.15, max_share_of_cost: 0.5, min_recovery: 0.03, confirm_minutes: 3 },
  // Weather starts unproven (in places it disagreed with Kalshi by 60+ points on 2026-12-03): it scores before it trades.
  core: { enabled: true, models: ["sports", "levels"], min_confidence: 0.6, max_positions: 40, skill_gate: true, skill_window: 200, skill_min_forecasts: 100 },
  models: {
    sports: {
      enabled: true,
      in_play_entries: false,
      leagues: ["nfl", "ncaaf", "nba", "ncaab", "nhl", "mlb", "epl", "laliga", "ucl", "mls"],
      spreads_and_totals: true,
      odds_api_daily_credits: 16,
    },
    weather: { enabled: true, min_kernel_sd: 1.5 },
    // The index markets score first (2026-12-09): the model put them at 40% on average, the market at 32%, and 12% won.
    levels: { enabled: true, crypto_vol_floor_pct: 25, index_vol_floor_pct: 8, index_entries: false },
  },
  universe: {
    categories: ["sports", "politics", "elections", "economics", "weather", "entertainment", "crypto", "financials", "commodities", "science", "mentions", "world"],
    min_volume_24h: 200,
    min_open_interest: 1_000,
    refresh_minutes: 10,
    watch_size: 600,
  },
  schedule: { digest_hours: 3 },
  wire: {
    mode: "live",
    thresholds: { annotate: 30, review: 55, evaluate: 70, critical: 85 },
    entry_confirmation: true,
    unexplained_move_entries: false,
    trigger_max_age_minutes: 15,
    symbol_cooldown_minutes: 30,
    max_event_cycles_per_hour: 6,
    max_event_cycles_per_day: 60,
    anomaly: { price_z: 4, volume_multiple: 5, market_z: 4 },
    disabled_sources: [],
    retention_days: 30,
    odds_swing_pts: 15,
    summaries: {
      enabled: true,
      min_severity: 55,
      max_per_hour: 40,
      skip_domains: ["wsj.com", "ft.com", "bloomberg.com", "nytimes.com", "economist.com", "theathletic.com"],
      pause_hours: [],
    },
  },
  agent: {
    level: "on",
    model: "local/qwen3.6-35b-a3b-q2",
    limits: {
      p0: { steps: 4, seconds: 60, thinking_tokens: 0 },
      p1: { steps: 6, seconds: 120, thinking_tokens: 0 },
      p2: { steps: 8, seconds: 240, thinking_tokens: 1_024 },
      p3: { steps: 12, seconds: 600, thinking_tokens: 2_048 },
    },
    wake_cooldown_minutes: 10,
    sweep_minutes: 120,
    envelope: {
      entries_per_day: 30,
      entries_per_hour: 8,
      max_open_positions: 30,
      symbol_action_minutes: 30,
      reentry_after_stop_hours: 6,
      flip_hours: 2,
    },
    public_thinking: false,
  },
}

export type SettingsPatch = DeepPartial<Settings>

export type SettingsValidation = SettingsValidationOf<Settings>

/** Applies a patch and validates the result. The only way settings change. */
export const applySettingsPatch = (base: Settings, patch: SettingsPatch): SettingsValidation => sharedApplySettingsPatch(settingsSchema, base, patch)

/** Stored settings, upgraded before they are read (the shared upgrade; nothing of this bot's own yet). */
export const upgradePredictionSettings = (stored: unknown): unknown => upgradeStoredSettings(stored)
