import {
  type BaseEventDataMap,
  type EngineEvent as EngineEventOf,
  eventForViewer as sharedEventForViewer,
  MODEL_EVENT_TYPES,
  type EventVisibility,
  type ServerFrame as ServerFrameOf,
} from "@mb/core/events"
import type { EventOutcome } from "./alpaca"
import type { ModelName } from "./markets"
import type { WireCategory } from "./wire"

export { clientFrameSchema, EVENT_SCHEMA_VERSION, eventEnvelopeSchema, STREAM_PROTOCOL_VERSION } from "@mb/core/events"
export type { ClientFrame, EventLevel, EventVisibility } from "@mb/core/events"

/**
 * The prediction bot's events for the live activity stream (engine → dashboard) and the persisted
 * `events` collection: the envelope, the protocol and the events every bot shares come from
 * @mb/core/events; the rest are this bot's. An event's `instrument` is a market ticker.
 */

export type EngineRunStatus = "starting" | "running" | "paused" | "halted" | "stopping"

/** What the engine's execution path is doing (the dashboard's status pill). */
export type CycleState = "idle" | "executing" | "settling"

export type RiskCheck = { name: string; ok: boolean; detail: string }

/** Who decided: the rule-based edge core, the agent, the owner, or code protecting the book. */
export type Decider = "core" | "agent" | "owner" | "rules"

type Shared = BaseEventDataMap<WireCategory, EngineRunStatus, CycleState>

export type EventDataMap = {
  "engine.started": Shared["engine.started"]
  "engine.stopping": Shared["engine.stopping"]
  "engine.status": Shared["engine.status"]
  "engine.heartbeat": Shared["engine.heartbeat"]
  /** A watched market's quote changed: `price` is the Yes midpoint (its probability). */
  "market.ticker": { symbol: string; price: number; bid: number | null; ask: number | null; change: number | null }
  /** The universe was rebuilt from Kalshi's open markets. */
  "market.universe": { markets: number; tradable: number; modeled: number; with_edge: number }
  "broker.connected": { channel: "trade_updates" | "rest" }
  "broker.disconnected": { channel: "trade_updates" | "rest"; reason: string }
  "ai.decision.proposed": {
    decision_id: string
    symbol: string
    outcome: EventOutcome | null
    action: string
    decider: Decider
    /** The decider's probability of the outcome, when it states one. */
    probability: number | null
    conviction: number | null
    rationale: string
  }
  "risk.checked": {
    decision_id: string
    symbol: string
    action: string
    approved: boolean
    reasons: string[]
    checks: RiskCheck[]
    qty: number | null
    notional_usd: number | null
  }
  "decision.result": { decision_id: string; symbol: string; action: string; status: "executed" | "rejected" | "failed" | "noop"; reason: string | null }
  "order.submitted": { order_id: string; symbol: string; outcome: EventOutcome; side: string; qty: number; limit_price: number; time_in_force: string; purpose: string }
  "order.updated": { order_id: string; symbol: string; status: string; filled_qty: number }
  "order.filled": { order_id: string; symbol: string; outcome: EventOutcome; side: string; qty: number; price: number; partial: boolean }
  "order.canceled": { order_id: string; symbol: string; reason: string }
  "order.rejected": { order_id: string; symbol: string; reason: string }
  "position.opened": { symbol: string; outcome: EventOutcome; qty: number; price: number | null; decider: Decider }
  "position.closed": { symbol: string; outcome: EventOutcome; realized_pnl_usd: number | null; return_pct: number | null; reason: string }
  /** A held market settled: the payout and the position's P&L. */
  "position.settled": { symbol: string; outcome: EventOutcome; result: "yes" | "no" | "void"; won: boolean; qty: number; payout_usd: number; pnl_usd: number }
  /** A model found an edge on a market (owner-visible audit of what the core saw). */
  "model.edge": { symbol: string; model: ModelName; p_yes: number; outcome: EventOutcome; price: number; edge: number; confidence: number; acted: boolean; reason: string | null }
  "command.received": Shared["command.received"]
  "command.completed": Shared["command.completed"]
  "command.failed": Shared["command.failed"]
  "summary.periodic": {
    equity_usd: number
    day_pnl_usd: number
    day_pnl_pct: number | null
    total_return_pct: number | null
    positions: number
    exposure_usd: number
  }
  "daily.stats": { day: string; pnl: number; pnl_pct: number; settled: number; won: number }
  "wire.item": Shared["wire.item"]
  "wire.notable": Shared["wire.notable"]
  "wire.trigger": Shared["wire.trigger"]
  "wire.source": Shared["wire.source"]
  "agent.woke": Shared["agent.woke"]
  "agent.step": Shared["agent.step"]
  "agent.answered": Shared["agent.answered"]
  "agent.watch": Shared["agent.watch"]
  "agent.breaker": Shared["agent.breaker"]
  "llm.call": Shared["llm.call"]
  "llm.delta": Shared["llm.delta"]
  "llm.done": Shared["llm.done"]
  "llm.status": Shared["llm.status"]
  error: Shared["error"]
  alert: Shared["alert"]
}

export type EventType = keyof EventDataMap

export type EngineEvent<T extends EventType = EventType> = EngineEventOf<EventDataMap, T>

/** Events that never reach a public (logged-out) viewer. */
export const OWNER_ONLY_EVENTS: ReadonlySet<EventType> = new Set<EventType>(["command.received", "command.completed", "command.failed", "error"])

/** High-frequency events that are streamed but not stored. */
export const EPHEMERAL_EVENTS: ReadonlySet<EventType> = new Set<EventType>(["market.ticker", "engine.heartbeat", ...MODEL_EVENT_TYPES])

/** Whether a viewer may see an event. Paper money: public viewers see amounts; only control and errors are owner-only. */
export const eventForViewer = (event: EngineEvent, scope: EventVisibility): EngineEvent | null => sharedEventForViewer(event, scope, OWNER_ONLY_EVENTS)

export type ServerFrame = ServerFrameOf<EngineEvent>
