import { llamaChat } from "@mb/agent/client"
import { checkEntry } from "@mb/agent/envelope"
import { newsObservations } from "@mb/agent/observations"
import { Agent, type AgentBot } from "@mb/agent/runtime"
import { errorMessage } from "@mb/engine-kit/log"
import { predictionAgentAnswerSchema, type PredictionAgentAnswer } from "@mb/prediction-core/agent"
import { MARKET_TICKER_PATTERN } from "@mb/prediction-core/markets"
import type { AgentFactory, AgentHost, AgentLayer } from "../engine"
import { actOnAnswer } from "./act"
import { agentAccount, envelopeHistory, type PredictionAgentDeps, yesPrice } from "./book"
import { PredictionObserver, predictionBrief } from "./observe"
import { PREDICTION_AGENT_PROMPT_VERSION, predictionAgentSystemPrompt } from "./prompts"
import { predictionAgentTools } from "./tools"

/**
 * The prediction agent (docs/plans/PREDICTION.md §4.5): awake around the clock (Kalshi's markets
 * trade around the clock). It trades the paper account beside the edge core, through the bot's own
 * execution path. The engine feeds it news (the wire policy's observe hook, and every stored item
 * for news watches), the watch set's quotes (held positions' moves), the model edges the core won't
 * take alone, and asks it for its status.
 *
 * Its symbols are market tickers (decisions, price watches) and entity keys (news, news watches):
 * news about an entity wakes it about the entity, and the brief lists the entity's markets.
 */

const isTicker = (s: string) => MARKET_TICKER_PATTERN.test(s) && !s.includes(":")

export const createPredictionAgent: AgentFactory = (host: AgentHost): AgentLayer => {
  const { ctx } = host
  const d: PredictionAgentDeps = { ...host, reviews: new Map() }
  let observer: PredictionObserver | null = null
  const held = () => new Set(d.held().map((h) => h.symbol))
  // A ticker in the universe or held, or an entity some market names.
  const known = (symbol: string) => {
    if (isTicker(symbol)) return !!d.universe.get(symbol.toUpperCase()) || held().has(symbol.toUpperCase())
    return symbol.includes(":") && d.marketsOf(symbol.toLowerCase()).length > 0
  }
  const price = (symbol: string) => (isTicker(symbol) ? yesPrice(d, symbol.toUpperCase()) : null)

  const bot: AgentBot<PredictionAgentAnswer> = {
    promptVersion: PREDICTION_AGENT_PROMPT_VERSION,
    system: () => predictionAgentSystemPrompt(),
    brief: (wake) => predictionBrief(d, wake),
    tools: predictionAgentTools(d),
    answer: predictionAgentAnswerSchema,
    known,
    act: (answer, episode) => actOnAnswer(d, answer, episode, known, (s, o, p) => observer?.reviewed(s, o, p)),
    tick: (now) => observer!.tick(now),
    // Entry ideas (a model edge) are not worth an episode while a buy can't happen.
    skip: async (wake) => {
      if (!wake.observations.every((o) => o.kind === "setup")) return null
      if (!ctx.alpaca) return "no broker: the bot's Alpaca keys aren't set"
      const closed = await d.exec.alpacaClosed()
      if (closed) return closed
      const paused = d.pause.get()
      if (paused) return `entries paused: ${paused.reason}`
      const e = checkEntry("", await envelopeHistory(d), ctx.settings.current.agent.envelope, Date.now())
      return e.approved ? null : `the envelope refuses entries: ${e.reason}`
    },
    account: () => agentAccount(d),
  }

  const agent = new Agent<PredictionAgentAnswer>({
    col: ctx.col,
    bus: ctx.bus,
    log: ctx.log.child({ component: "agent" }),
    settings: () => ctx.settings.current.agent,
    settingsVersion: () => ctx.settings.version,
    chat: host.llmUrl ? llamaChat(host.llmUrl) : null,
    models: host.feed,
    calls: host.calls,
    alert: (title, message, key) => ctx.alerts.send("warning", title, message, { key, path: "/agent" }),
    blocked: () => {
      const st = ctx.state.state
      return st.kill_switch.engaged ? "the kill switch is engaged" : st.status !== "running" ? `trading is ${st.status}` : null
    },
    price,
    bot,
    archive: host.history,
    pause: host.pause,
    promotion: host.promotion,
    signal: ctx.signal,
  })
  observer = new PredictionObserver(d, (o) => agent.observe(o), () => agent.lastEpisodeAt?.getTime() ?? 0)

  return {
    agent,
    onCandidate: (item, c) => {
      if (!agent.on) return
      try {
        // News subjects are entities; a held market's entities count as held.
        const heldEntities = new Set(d.held().flatMap((h) => d.entitiesOf(h.symbol)))
        for (const o of newsObservations(item, c, { held: heldEntities, critical: ctx.settings.current.wire.thresholds.critical })) agent.observe(o)
      } catch (e) {
        ctx.log.warn("agent news observation failed", { error: errorMessage(e) })
      }
    },
    onReview: (c) => {
      if (agent.on) observer?.onReview(c)
    },
    onMoves: (moves) => {
      if (agent.on) observer?.moves(moves)
    },
  }
}
