import type { DossierRow as DossierRowOf, WireItemDoc as WireItemDocOf } from "@mb/core/wire"

export { NOTABLE_REASONS, TIER_FACTOR, WIRE_KINDS } from "@mb/core/wire"
export type {
  EventFocus,
  NotableReason,
  TriggerRequest,
  WireKind,
  WireSourceHealth,
  WireSourceState,
  WireStatus,
  WireTier,
  WireTriggerAction,
  WireTriggerDoc,
  WireTriggerStatus,
} from "@mb/core/wire"

/**
 * The news engine ("wire"): the shared document types (@mb/core/wire) bound to the prediction
 * bot's categories. An item's symbols are entities, not tickers: `team:nfl:KC`,
 * `person:donald-trump`, `city:NYC`, `asset:BTC` (./markets.ts), which the engine maps to the
 * markets that name them.
 */

/** Categories, with their starting severity base. general, venue_outage and venue_status are required by @mb/wire. */
export const CATEGORY_BASE = {
  injury: 80,
  election_result: 80,
  legal_ruling: 70,
  suspension: 70,
  lineup: 65,
  game_result: 60,
  policy_statement: 60,
  macro_release: 55,
  weather_alert: 55,
  trade_signing: 50,
  coaching_change: 50,
  poll: 50,
  forecast_change: 45,
  line_move: 45,
  odds_swing: 40,
  venue_outage: 40,
  award: 40,
  launch: 35,
  entertainment: 30,
  sentiment_spike: 30,
  venue_status: 20,
  general: 10,
} as const satisfies Record<string, number>

export type WireCategory = keyof typeof CATEGORY_BASE
export const WIRE_CATEGORIES = Object.keys(CATEGORY_BASE) as WireCategory[]

export type WireItemDoc = WireItemDocOf<WireCategory>

/** A compact item row for prompts, events and the dossier. */
export type DossierRow = DossierRowOf<WireCategory>
