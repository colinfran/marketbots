import { checkEntry } from "@mb/agent/envelope"
import type { EpisodeInfo } from "@mb/agent/runtime"
import type { AgentAction } from "@mb/core/agent"
import { errorMessage } from "@mb/engine-kit/log"
import { type NormalizedDecision, normalizePredictionDecisions, type PredictionAgentAnswer } from "@mb/prediction-core/agent"
import type { DecisionDoc } from "@mb/prediction-core/db"
import { envelopeHistory, type PredictionAgentDeps } from "./book"

/**
 * Acts on the agent's answer in the paper account (docs/plans/PREDICTION.md §4.5): its buys,
 * normalized (one per market, at most four, none on a market it holds), by conviction, each through
 * the bot's one execution path (src/bot/execute.ts: the risk checks, code's sizing from the
 * probability, a limit at the touch). Each buy reaches the execution path with the probability of its
 * own side, and a buy whose probabilities say the other side is the cheap one is refused there (the
 * check "side"). The agent never sells: a position is held until its market settles, or until the
 * cut-loss rule sells it (../bot/cut-loss.ts).
 *
 * A buy must also pass the envelope (the agent's own rate limits) and the breakers' pause. Owner
 * questions are read-only.
 */

const action = (d: NormalizedDecision, outcome: AgentAction["outcome"], detail: string | null): AgentAction => ({
  symbol: d.symbol,
  action: `buy ${d.outcome}`,
  conviction: d.conviction,
  outcome,
  detail,
})

const outcomeOf = (dec: NormalizedDecision, doc: DecisionDoc): AgentAction => {
  if (doc.status === "executed") return action(dec, "filled", doc.reason)
  return action(dec, "rejected", doc.status === "failed" ? `failed: ${doc.reason ?? ""}` : doc.reason)
}

export const actOnAnswer = async (d: PredictionAgentDeps, answer: PredictionAgentAnswer, episode: EpisodeInfo, known: (symbol: string) => boolean): Promise<AgentAction[]> => {
  const heldBy = new Map(d.held().map((h) => [h.symbol, h]))
  const { decisions, dropped } = normalizePredictionDecisions(answer.decisions, { known, held: (s) => heldBy.get(s)?.outcome ?? null })
  const out: AgentAction[] = dropped.map((why) => ({ symbol: why.split(":")[0] ?? "", action: "unknown", conviction: 0, outcome: "rejected", detail: why }))
  if (episode.readOnly) return [...out, ...decisions.map((dec) => action(dec, "read_only", "an owner's question: nothing is acted on"))]

  const sorted = [...decisions].sort((a, b) => b.conviction - a.conviction)
  const wireItemIds = [...new Set(episode.wake.observations.flatMap((o) => o.refs?.item_ids ?? []))]
  for (const dec of sorted) {
    try {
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
        triggerKind: "agent",
      })
      out.push(outcomeOf(dec, doc))
    } catch (e) {
      d.ctx.log.warn("agent decision failed", { symbol: dec.symbol, error: errorMessage(e) })
      out.push(action(dec, "rejected", `failed: ${errorMessage(e)}`))
    }
  }
  return out
}
