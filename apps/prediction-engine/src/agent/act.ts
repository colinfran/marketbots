import { checkEntry } from "@mb/agent/envelope"
import { newsWoke } from "@mb/agent/observations"
import type { EpisodeInfo } from "@mb/agent/runtime"
import type { AgentAction } from "@mb/core/agent"
import { errorMessage } from "@mb/engine-kit/log"
import { type NormalizedDecision, normalizePredictionDecisions, type PredictionAgentAnswer, type PredictionDecision } from "@mb/prediction-core/agent"
import type { DecisionDoc } from "@mb/prediction-core/db"
import { sellPrice } from "@mb/prediction-core/markets"
import { envelopeHistory, type PredictionAgentDeps, quoteOf } from "./book"

/**
 * Acts on the agent's answer in the paper account (docs/plans/PREDICTION.md §4.5): its decisions,
 * normalized (one per market and side, at most four new positions, nothing on a side it doesn't hold),
 * sales first, then exits, holds and buys by conviction, each through the bot's one execution path
 * (src/bot/execute.ts: the risk checks, code's sizing from the probability, a limit at the touch).
 * The agent states the probability of Yes; each decision reaches the execution path with the
 * probability of its own side (normalization), and a buy whose probability says the other side is the
 * cheap one is refused there (the check "side").
 *
 * A buy must also pass the envelope (the agent's own rate limits) and the breakers' pause. An edge
 * core position may be sold only in an episode news about it woke (or the owner's review): its model
 * ends it otherwise. Owner questions are read-only.
 */

const ORDER: Record<PredictionDecision["action"], number> = { sell: 0, adjust_exits: 1, hold: 2, buy: 3 }

const action = (d: NormalizedDecision, outcome: AgentAction["outcome"], detail: string | null): AgentAction => ({
  symbol: d.symbol,
  action: `${d.action} ${d.outcome}`,
  conviction: d.conviction,
  outcome,
  detail,
})

const outcomeOf = (dec: NormalizedDecision, doc: DecisionDoc): AgentAction => {
  if (doc.status === "executed") return action(dec, dec.action === "adjust_exits" ? "updated" : dec.action === "hold" ? "held" : "filled", doc.reason)
  if (doc.status === "noop") return action(dec, dec.action === "hold" ? "held" : "rejected", doc.reason)
  return action(dec, "rejected", doc.status === "failed" ? `failed: ${doc.reason ?? ""}` : doc.reason)
}

export const actOnAnswer = async (
  d: PredictionAgentDeps,
  answer: PredictionAgentAnswer,
  episode: EpisodeInfo,
  known: (symbol: string) => boolean,
  reviewed: (symbol: string, outcome: "yes" | "no", price: number | null) => void,
): Promise<AgentAction[]> => {
  const heldBy = new Map(d.held().map((h) => [h.symbol, h]))
  const { decisions, dropped } = normalizePredictionDecisions(answer.decisions, { known, held: (s) => heldBy.get(s)?.outcome ?? null })
  const out: AgentAction[] = dropped.map((why) => ({ symbol: why.split(":")[0] ?? "", action: "unknown", conviction: 0, outcome: "rejected", detail: why }))
  if (episode.readOnly) return [...out, ...decisions.map((dec) => action(dec, "read_only", "an owner's question: nothing is acted on"))]

  const sorted = [...decisions].sort((a, b) => ORDER[a.action] - ORDER[b.action] || b.conviction - a.conviction)
  const wireItemIds = [...new Set(episode.wake.observations.flatMap((o) => o.refs?.item_ids ?? []))]
  for (const dec of sorted) {
    const held = heldBy.get(dec.symbol)
    try {
      if (dec.action === "buy") {
        if (episode.entriesPaused) {
          out.push(action(dec, "blocked", episode.entriesPaused))
          continue
        }
        const env = checkEntry(dec.symbol, await envelopeHistory(d), d.ctx.settings.current.agent.envelope, Date.now())
        if (!env.approved) {
          out.push(action(dec, "blocked", `envelope: ${env.reason}`))
          continue
        }
        const doc = await d.exec.enter({
          symbol: dec.symbol,
          outcome: dec.outcome,
          probability: dec.probability,
          maxPrice: dec.max_price,
          decider: "agent",
          model: "agent",
          conviction: dec.conviction,
          thesis: dec.thesis,
          evidence: dec.evidence,
          episodeId: episode.id,
          wireItemIds,
          takeProfit: dec.take_profit,
          stop: dec.stop,
          triggerKind: "agent",
        })
        out.push(outcomeOf(dec, doc))
        if (doc.status === "executed") reviewed(dec.symbol, dec.outcome, doc.price)
        continue
      }
      // Held positions only from here on (normalization dropped the rest).
      if (held?.book === "core" && dec.action === "sell") {
        const entities = d.entitiesOf(dec.symbol)
        const woke = newsWoke(episode.wake.observations, dec.symbol) || entities.some((e) => newsWoke(episode.wake.observations, e))
        if (!woke) {
          out.push(action(dec, "blocked", "an edge-core position: sell it only when news about it woke you (its model ends it otherwise)"))
          continue
        }
      }
      const q = quoteOf(d, dec.symbol)
      const price = q ? sellPrice(q, dec.outcome) : null
      let doc: DecisionDoc
      if (dec.action === "sell") {
        doc = await d.exec.exit({ symbol: dec.symbol, outcome: dec.outcome, reason: dec.thesis.slice(0, 160) || "the agent's sale", decider: "agent", probability: dec.probability, episodeId: episode.id, wireItemIds, triggerKind: "agent" })
      } else if (dec.action === "adjust_exits") {
        doc = await d.exec.adjustExits({ symbol: dec.symbol, outcome: dec.outcome, takeProfit: dec.take_profit, stop: dec.stop, decider: "agent", probability: dec.probability, rationale: dec.thesis, episodeId: episode.id })
      } else {
        doc = await d.exec.hold({ symbol: dec.symbol, outcome: dec.outcome, probability: dec.probability, decider: "agent", rationale: dec.thesis, evidence: dec.evidence, episodeId: episode.id, wireItemIds })
      }
      out.push(outcomeOf(dec, doc))
      reviewed(dec.symbol, dec.outcome, price)
    } catch (e) {
      d.ctx.log.warn("agent decision failed", { symbol: dec.symbol, action: dec.action, error: errorMessage(e) })
      out.push(action(dec, "rejected", `failed: ${errorMessage(e)}`))
    }
  }
  return out
}
