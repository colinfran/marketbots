import { CATEGORIES } from "@mb/prediction-core/markets"
import { CORE_MODELS, SPORTS_LEAGUES } from "@mb/prediction-core/settings"
import { AGENT_SETTINGS_SECTIONS, type SettingsSection } from "@mb/ui/lib/settings-fields"

/**
 * Every tunable setting on the Admin page, grouped (tests/settings-sections.test.ts checks that each
 * setting has exactly one field). The shared form (@mb/ui/settings-form) sends only the changed
 * fields, as a patch the engine validates against the full schema. Prices and edges are in dollars
 * per contract (0.04 = 4¢).
 */
export const SETTINGS_SECTIONS: SettingsSection[] = [
  {
    title: "Sizing and limits",
    fields: [
      { path: "risk.kelly_fraction", label: "Kelly fraction (1 = full Kelly, 0.5 = half, 0.25 = cautious)", kind: "number", step: 0.05 },
      { path: "risk.max_position_pct", label: "Max per market (% of equity)", kind: "number", step: 0.5 },
      { path: "risk.max_event_pct", label: "Max per event: all its markets together (% of equity)", kind: "number", step: 0.5 },
      { path: "risk.max_category_pct", label: "Max per category (% of equity)", kind: "number" },
      { path: "risk.max_open_positions", label: "Max open positions", kind: "number" },
      { path: "risk.cash_reserve_pct", label: "Cash always kept (% of equity)", kind: "number" },
      { path: "risk.max_book_take_pct", label: "Max share of the contracts Kalshi shows at the order's price (%)", kind: "number" },
      { path: "risk.min_order_usd", label: "Smallest order worth sending ($)", kind: "number" },
      { path: "risk.max_orders_per_day", label: "Max orders per New York day", kind: "number" },
      { path: "risk.max_daily_loss_pct", label: "Day loss that stops new entries (%)", kind: "number", step: 0.5 },
    ],
  },
  {
    title: "Entries",
    fields: [
      { path: "risk.min_price", label: "Lowest price bought ($, 0.04 = 4¢)", kind: "number", step: 0.01 },
      { path: "risk.max_price", label: "Highest price bought ($)", kind: "number", step: 0.01 },
      { path: "risk.max_spread", label: "Widest Yes spread for an entry ($)", kind: "number", step: 0.01 },
      { path: "risk.min_minutes_to_close", label: "Entries need at least this long before the close (min)", kind: "number" },
      { path: "risk.max_days_to_close", label: "Entries only this close to the close (days)", kind: "number" },
      { path: "risk.quote_tolerance", label: "Alpaca's quote must match Kalshi's within ($)", kind: "number", step: 0.005 },
      { path: "risk.reentry_cooldown_minutes", label: "No re-entry into a market after leaving it for (min)", kind: "number" },
      { path: "risk.alpaca_hours_only", label: "Only while the stock market is open (Alpaca's paper simulator leaves event-contract orders pending otherwise)", kind: "boolean" },
    ],
  },
  {
    title: "Edges (dollars per contract, after the spread and fees)",
    fields: [
      { path: "edge.core_min", label: "Edge core: minimum edge to enter ($)", kind: "number", step: 0.005 },
      { path: "edge.agent_min", label: "Agent: minimum edge against its own probability ($)", kind: "number", step: 0.005 },
      { path: "edge.review_above", label: "A model edge above this goes to the agent instead ($)", kind: "number", step: 0.01 },
    ],
  },
  {
    title: "Cutting losses (any position, the core's or the agent's)",
    fields: [
      { path: "exit.cut_losses", label: "Sell a position its market has all but ruled out, for what's left, rather than hold it to $0", kind: "boolean" },
      { path: "exit.max_bid", label: "…when the side held is bid at or below ($, 0.15 = 15¢)", kind: "number", step: 0.01 },
      { path: "exit.max_share_of_cost", label: "…and at or below this share of its cost (0.5 = it has lost half its value)", kind: "number", step: 0.05 },
      { path: "exit.min_recovery", label: "…and the sale recovers at least this per contract after the fee ($)", kind: "number", step: 0.01 },
      { path: "exit.confirm_minutes", label: "…all of it for this many minutes in a row", kind: "number" },
    ],
  },
  {
    title: "Edge core (rules)",
    fields: [
      { path: "core.enabled", label: "On", kind: "boolean" },
      { path: "core.models", label: `Models it trades on (comma-separated: ${CORE_MODELS.join(", ")}); the others record forecasts to be scored first`, kind: "idlist" },
      { path: "core.min_confidence", label: "A model's confidence needed to act (0–1)", kind: "number", step: 0.05 },
      { path: "core.max_positions", label: "Max core positions", kind: "number" },
      { path: "core.skill_gate", label: "Skill gate: a model worse than the market stops opening positions", kind: "boolean" },
      { path: "core.skill_window", label: "Skill gate: judged on its last N resolved forecasts", kind: "number" },
      { path: "core.skill_min_forecasts", label: "Skill gate: applies from this many resolved forecasts", kind: "number" },
    ],
  },
  {
    title: "Model: sportsbook consensus",
    fields: [
      { path: "models.sports.enabled", label: "On", kind: "boolean" },
      { path: "models.sports.in_play_entries", label: "New entries once a game has started (exits always allowed)", kind: "boolean" },
      { path: "models.sports.spreads_and_totals", label: "Spread and total markets too (lower confidence than winners)", kind: "boolean" },
      { path: "models.sports.leagues", label: `Leagues (comma-separated: ${SPORTS_LEAGUES.join(", ")})`, kind: "idlist" },
      { path: "models.sports.odds_api_daily_credits", label: "The Odds API credits per day (the free plan has 500 a month)", kind: "number" },
    ],
  },
  {
    title: "Model: weather ensemble",
    fields: [
      { path: "models.weather.enabled", label: "On", kind: "boolean" },
      { path: "models.weather.min_kernel_sd", label: "Kernel width floor before a station's own error is learned (°F)", kind: "number", step: 0.1 },
    ],
  },
  {
    title: "Model: volatility (crypto and index levels)",
    fields: [
      { path: "models.levels.enabled", label: "On", kind: "boolean" },
      { path: "models.levels.crypto_vol_floor_pct", label: "Crypto volatility never assumed below (% a year)", kind: "number" },
      { path: "models.levels.index_vol_floor_pct", label: "Index and commodity volatility never assumed below (% a year)", kind: "number" },
      {
        path: "models.levels.index_entries",
        label: "The core trades the S&P 500 and Nasdaq-100 on it (off: their forecasts are scored first; turn on once Analytics shows its Financials row beating the market)",
        kind: "boolean",
      },
    ],
  },
  {
    title: "Universe",
    fields: [
      { path: "universe.categories", label: `Categories traded (comma-separated: ${CATEGORIES.join(", ")})`, kind: "idlist" },
      { path: "universe.min_volume_24h", label: "Tradable from this many contracts traded in 24 h", kind: "number" },
      { path: "universe.min_open_interest", label: "…or this many contracts open", kind: "number" },
      { path: "universe.refresh_minutes", label: "Read Kalshi's open markets every (min)", kind: "number" },
      { path: "universe.watch_size", label: "Markets whose quotes are polled every 15 s", kind: "number" },
      { path: "account.starting_capital", label: "Starting capital ($), for total return", kind: "number" },
    ],
  },
  {
    title: "Wake-ups",
    fields: [
      { path: "schedule.digest_hours", label: "Digest of busy markets no model covers, every (h, 0 = none)", kind: "number", step: 0.5 },
    ],
  },
  {
    title: "News engine",
    fields: [
      { path: "wire.mode", label: "Mode (off: the news engine stops, and no news reaches the agent)", kind: "select", options: ["live", "off"] },
      { path: "wire.thresholds.annotate", label: "Severity: annotate", kind: "number" },
      { path: "wire.thresholds.review", label: "Severity: review a holding", kind: "number" },
      { path: "wire.thresholds.evaluate", label: "Severity: evaluate an entry", kind: "number" },
      { path: "wire.thresholds.critical", label: "Severity: critical", kind: "number" },
      { path: "wire.entry_confirmation", label: "Entries need confirmation", kind: "boolean" },
      { path: "wire.unexplained_move_entries", label: "An unexplained move in a market we don't hold wakes the agent for an entry", kind: "boolean" },
      { path: "wire.trigger_max_age_minutes", label: "Only items newer than this can trigger (min)", kind: "number" },
      { path: "wire.symbol_cooldown_minutes", label: "Per-entity trigger cooldown (min)", kind: "number" },
      { path: "wire.max_event_cycles_per_hour", label: "News wake-ups per hour", kind: "number" },
      { path: "wire.max_event_cycles_per_day", label: "News wake-ups per day", kind: "number" },
      { path: "wire.anomaly.price_z", label: "Price shock z-score", kind: "number", step: 0.5 },
      { path: "wire.anomaly.volume_multiple", label: "Volume shock (× median)", kind: "number", step: 0.5 },
      { path: "wire.anomaly.market_z", label: "Market shock z-score", kind: "number", step: 0.5 },
      { path: "wire.odds_swing_pts", label: "Odds swing (pts in an hour)", kind: "number" },
      { path: "wire.retention_days", label: "Keep news items (days)", kind: "number" },
      { path: "wire.disabled_sources", label: "Disabled sources (ids, comma-separated)", kind: "idlist" },
    ],
  },
  {
    title: "Article summaries (local model: the News page and the agent's news)",
    fields: [
      { path: "wire.summaries.enabled", label: "Summarize important articles", kind: "boolean" },
      { path: "wire.summaries.min_severity", label: "Min severity (notable items always)", kind: "number" },
      { path: "wire.summaries.max_per_hour", label: "Max articles per hour", kind: "number" },
      { path: "wire.summaries.skip_domains", label: "Never fetch (domains, comma-separated)", kind: "idlist" },
      { path: "wire.summaries.pause_hours", label: "Pause hours (UTC ranges, e.g. 22-6)", kind: "idlist" },
    ],
  },
  ...AGENT_SETTINGS_SECTIONS,
]
