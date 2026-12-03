"use client"

import { MODEL_LABEL, type ModelName } from "@mb/prediction-core/markets"
import type { EngineEvent, EventDataMap } from "@mb/prediction-core/events"
import { AGENT_ICONS, agentDetail, agentLinks, isAgentEvent } from "@mb/ui/agent-events"
import type { BotKit } from "@mb/ui/kit"
import {
  ActivityIcon,
  AlertTriangleIcon,
  ArrowDownRightIcon,
  ArrowUpRightIcon,
  BotIcon,
  BrainIcon,
  FlagIcon,
  LayersIcon,
  type LucideIcon,
  NewspaperIcon,
  ShieldXIcon,
  TargetIcon,
  WalletIcon,
  ZapIcon,
} from "lucide-react"
import Link from "next/link"
import { STATUS_STYLES } from "@/components/bits"
import { BotMark } from "@/components/bot-mark"
import { dayClock, edge, marketHref, outcomeLabel, pct, price, prob, time, tone, usd, wireSource } from "@/lib/format"
import { cn } from "@/lib/utils"

/**
 * PredictionMarketBot's kit for the shared dashboard components (@mb/ui/kit): brand, formatting,
 * links, and the catalog of the bot's events that drives the live UI.
 */

/** What the execution path is doing while decisions go through it. */
export const STATE_LABEL: Record<string, string> = {
  idle: "Idle",
  executing: "Executing",
  settling: "Settling",
}

const ICONS: Partial<Record<string, LucideIcon>> = {
  "ai.decision.proposed": BrainIcon,
  "decision.result": ActivityIcon,
  "risk.checked": ShieldXIcon,
  "order.submitted": WalletIcon,
  "order.filled": WalletIcon,
  "order.rejected": AlertTriangleIcon,
  "order.canceled": WalletIcon,
  "position.opened": ArrowUpRightIcon,
  "position.closed": ArrowDownRightIcon,
  "position.settled": FlagIcon,
  "model.edge": TargetIcon,
  "market.universe": LayersIcon,
  alert: AlertTriangleIcon,
  error: AlertTriangleIcon,
  "engine.status": BotIcon,
  "wire.item": NewspaperIcon,
  "wire.notable": NewspaperIcon,
  "wire.trigger": ZapIcon,
  ...AGENT_ICONS,
}

const NOTABLE_WHY: Record<string, string> = { triggered: "it woke the agent", held: "it names a holding", focus: "the agent is watching it", market: "market-wide", cited: "cited by the AI" }

const signedUsd = (value: number) => <span className={tone(value)}>{usd(value, { sign: true })}</span>

/** Extra line under an event: the agent's, the decision's probability and rationale, risk reasons, a news link, a model's edge, a result. */
const detail = (e: EngineEvent): React.ReactNode => {
  if (isAgentEvent(e)) return agentDetail(e)
  if (e.type === "ai.decision.proposed") {
    const d = e.data as EventDataMap["ai.decision.proposed"]
    return [d.probability !== null ? `${outcomeLabel(d.outcome)} ${prob(d.probability)}` : null, d.rationale].filter(Boolean).join(" · ")
  }
  if (e.type === "risk.checked") {
    const d = e.data as EventDataMap["risk.checked"]
    return d.approved ? null : d.reasons.join(" · ")
  }
  if (e.type === "decision.result") {
    const d = e.data as EventDataMap["decision.result"]
    return d.reason
  }
  if (e.type === "model.edge") {
    const d = e.data as EventDataMap["model.edge"]
    const label = MODEL_LABEL[d.model as ModelName] ?? d.model
    return `${label}: Yes ${prob(d.p_yes)} · ${outcomeLabel(d.outcome)} at ${price(d.price)} · edge ${edge(d.edge)} · ${d.acted ? "acted" : (d.reason ?? "not acted")}`
  }
  if (e.type === "position.settled") {
    const d = e.data as EventDataMap["position.settled"]
    return (
      <>
        {d.result === "void" ? "Voided" : d.won ? "Won" : "Lost"}: {d.qty} {outcomeLabel(d.outcome)} paid {usd(d.payout_usd)} · {signedUsd(d.pnl_usd)}
      </>
    )
  }
  if (e.type === "position.closed") {
    const d = e.data as EventDataMap["position.closed"]
    if (d.realized_pnl_usd === null) return d.reason
    return (
      <>
        {signedUsd(d.realized_pnl_usd)} realized{d.return_pct !== null ? ` (${pct(d.return_pct)})` : ""} · {d.reason}
      </>
    )
  }
  const d = e.data as Record<string, unknown>
  if (e.type === "wire.item" && typeof d.url === "string") {
    return (
      <a href={d.url} target="_blank" rel="noopener noreferrer nofollow" className="hover:text-foreground underline underline-offset-2">
        {wireSource(String(d.source ?? "source"), typeof d.domain === "string" ? d.domain : null)} · severity {String(d.severity)}
      </a>
    )
  }
  if (e.type === "wire.notable") return `Now notable: ${NOTABLE_WHY[String(d.reason)] ?? String(d.reason)} · severity ${String(d.severity)}`
  if (e.type === "wire.trigger") return `${String(d.action ?? "").replace(/_/g, " ")}: ${String(d.reason ?? "")}`
  return null
}

/** Under an event: its episode (the agent's) or its market. */
const links = (e: EngineEvent): React.ReactNode => {
  if (isAgentEvent(e)) return agentLinks(e)
  if (!e.instrument) return null
  return (
    <p className="mt-0.5 flex gap-3 text-xs">
      <Link href={marketHref(e.instrument)} className="text-muted-foreground hover:text-foreground font-mono underline underline-offset-2">
        {e.instrument}
      </Link>
    </p>
  )
}

/** The mark in the brand color (--series-3). */
function PredictionMark({ className }: { className?: string }) {
  return <BotMark className={cn("text-series-3", className)} />
}

export const kit: BotKit<EngineEvent> = {
  name: "PredictionMarketBot",
  Mark: PredictionMark,
  stream: {
    maxEvents: 500,
    // `price` is the Yes midpoint. Its change is in dollars, not a percentage, so it isn't shown as one.
    mapTicker: (data) => {
      const d = data as EventDataMap["market.ticker"]
      return { symbol: d.symbol, bid: d.bid, ask: d.ask, last: d.price, change_pct: null }
    },
  },
  format: { price, time, dateTime: dayClock },
  symbolHref: marketHref,
  sourceLabel: wireSource,
  statusStyles: STATUS_STYLES,
  // The header keeps the engine's state off phone widths.
  pillStateClassName: "hidden md:inline",
  events: {
    stateLabels: STATE_LABEL,
    icons: ICONS,
    filters: {
      ai: (e) => isAgentEvent(e) || /^(ai|decision)\./.test(e.type),
      news: (e) => e.type === "wire.item" || e.type === "wire.notable" || e.type === "wire.trigger",
      trades: (e) => /^(order|position|risk|decision|model)\./.test(e.type),
      system: (e) => /^(engine|broker|market|command|alert|error|summary|daily)/.test(e.type),
    },
    refreshOn: new Set([
      "order.filled",
      "position.opened",
      "position.closed",
      "position.settled",
      "decision.result",
      "engine.status",
      "command.completed",
      "command.failed",
      "summary.periodic",
      "daily.stats",
      "market.universe",
      "agent.woke",
      "agent.step",
      "agent.answered",
      "agent.watch",
      "agent.breaker",
    ]),
    // The agent's lookups are debug-level, but worth a line in the feed.
    feedDebug: new Set(["agent.step"]),
    feedHidden: new Set([]),
    summary: (e) => e.summary,
    detail,
    links,
  },
}
