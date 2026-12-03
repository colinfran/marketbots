import type { Settings } from "@mb/prediction-core/settings"
import type { WireCategory } from "@mb/prediction-core/wire"
import { WirePolicy as WirePolicyOf, type Candidate, type PolicyDeps, type Rules as RulesOf } from "@mb/wire/trigger"

export type { Candidate } from "@mb/wire/trigger"

/**
 * The prediction bot's trigger rules (docs/plans/PREDICTION.md §4.5). They only say what an item
 * could justify; the agent sees every candidate through the policy's observe hook, and the shared
 * gates (@mb/wire/trigger) decide whether it also fires now or is held back, and record why.
 * Markets trade around the clock, so there is no session gate; and there is no emergency action:
 * exits are the agent's and the edge core's, through the one execution path.
 *
 * Symbols are entities (./entities.ts). An entity is held when a market the bot holds names it.
 * Direction barely matters here: a held position can be Yes or No, and an entry can buy either
 * side, so the rules look at what an item is about and how loud it is, not which way it cuts.
 *
 *   held_event       an entity of a held market at review severity, in a category that settles
 *                    or moves markets (injury, lineup, suspension, ruling, result)       → review, P0
 *   held_news        an entity of a held market, any other news (at review severity, or below it
 *                    when the lexicon found a category)                                  → review, P1
 *   held_game_start  a held team's game started (ESPN scoreboards)                       → review, P2
 *   held_shock       a price anomaly on a held entity                                     → review, P0
 *   entry_event      one to three entities not held, at evaluate severity, in an entry
 *                    category                                                     → evaluate, P1 (entry)
 *   market_news      a market-wide item at critical severity while anything is held → market_review, P1
 *   venue_outage     Alpaca's status page reporting an incident at review severity        → alert only
 *
 * Context only, never a trigger: odds swings (Kalshi and Polymarket readings), attention spikes,
 * calendar entries.
 */

/** The agent's wake priority for each rule's candidates (the agent layer maps a candidate's rule to its observation priority). */
export const RULE_PRIORITY = {
  held_event: "p0",
  held_shock: "p0",
  held_news: "p1",
  entry_event: "p1",
  market_news: "p1",
  held_game_start: "p2",
  venue_outage: "p1",
} as const satisfies Record<string, "p0" | "p1" | "p2" | "p3">

export type PredictionRule = keyof typeof RULE_PRIORITY

/** News that settles or moves a held market at once. */
const EVENT_CATEGORIES = new Set<WireCategory>(["injury", "lineup", "suspension", "legal_ruling", "game_result", "election_result"])

/** Categories that can start an entry: information a price may not have absorbed yet. */
export const ENTRY_CATEGORIES = new Set<WireCategory>([
  "injury",
  "lineup",
  "suspension",
  "poll",
  "legal_ruling",
  "policy_statement",
  "macro_release",
  "forecast_change",
  "election_result",
  "award",
  "entertainment",
])

/** Readings and schedules: context for the agent's brief, never a trigger by themselves. */
const CONTEXT_CATEGORIES = new Set<WireCategory>(["odds_swing", "sentiment_spike"])

/**
 * The shared policy reads the bot's settings with a `wire.emergency_action`; the prediction bot has
 * none (its schema has no such field), so the policy sees "review", which does nothing more.
 */
export type PolicySettings = Omit<Settings, "wire"> & { wire: Settings["wire"] & { emergency_action: "review" } }

export const policySettings = (s: Settings): PolicySettings => ({ ...s, wire: { ...s.wire, emergency_action: "review" } })

type Rules = RulesOf<WireCategory, PolicySettings>

export const predictionRules: Rules = async (item, ctx) => {
  const t = ctx.settings.wire.thresholds
  const s = item.severity
  const held = item.symbols.filter((x) => ctx.held.has(x))
  const anyHeld = ctx.held.size > 0

  if (item.kind === "anomaly") {
    if (held.length) return [{ rule: "held_shock", action: "review", symbols: held, entry: false }]
    return []
  }
  if (CONTEXT_CATEGORIES.has(item.category) || item.kind === "calendar" || item.kind === "sentiment") return []
  if (item.category === "venue_outage") {
    return anyHeld && s >= t.review && item.source.startsWith("status:") ? [{ rule: "venue_outage", action: "alert_only", symbols: [], entry: false, alert: true }] : []
  }

  const out: Candidate[] = []
  if (held.length) {
    if (item.meta.game_state === "in") out.push({ rule: "held_game_start", action: "review", symbols: held, entry: false })
    else if (s >= t.review && EVENT_CATEGORIES.has(item.category)) out.push({ rule: "held_event", action: "review", symbols: held, entry: false, alert: s >= t.critical })
    else if (s >= t.review || item.category !== "general") out.push({ rule: "held_news", action: "review", symbols: held, entry: false })
  }
  const fresh = item.symbols.filter((x) => !ctx.held.has(x))
  if (fresh.length && fresh.length <= 3 && s >= t.evaluate && ENTRY_CATEGORIES.has(item.category) && item.meta.game_state === undefined) {
    out.push({ rule: "entry_event", action: "evaluate", symbols: fresh, entry: true })
  }
  if (!item.symbols.length && s >= t.critical && anyHeld) out.push({ rule: "market_news", action: "market_review", symbols: [], entry: false })
  return out
}

export type PredictionPolicyDeps = Omit<PolicyDeps<WireCategory, PolicySettings>, "settings" | "rules" | "emergency" | "session"> & {
  /** The bot's live settings; the policy adds the "review" emergency action itself. */
  settings: () => Settings
  /** Defaults to predictionRules. */
  rules?: Rules
}

/** The trigger policy (@mb/wire/trigger) for the prediction bot's items and settings. */
export class WirePolicy extends WirePolicyOf<WireCategory, PolicySettings> {
  constructor(d: PredictionPolicyDeps) {
    const settings = d.settings
    super({
      ...d,
      settings: () => policySettings(settings()),
      rules: d.rules ?? predictionRules,
      // Never called: the emergency action is always "review".
      emergency: async () => "no emergency action: exits go through the agent and the edge core",
    })
  }
}
