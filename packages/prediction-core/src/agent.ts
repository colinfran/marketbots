import { agentAnswerFields } from "@mb/core/agent"
import { z } from "zod"
import { OUTCOMES } from "./markets"

/**
 * The prediction agent's answer: decisions about markets, each with the agent's own probability, so
 * code can check the edge and size the trade (docs/plans/PREDICTION.md §4.5), plus the watches,
 * notes and reply every bot's answer has. The schema avoids numeric bounds (the grammar and some
 * providers dislike them); `normalizePredictionDecisions` enforces them.
 */

export const PREDICTION_ACTIONS = ["buy", "sell", "adjust_exits", "hold"] as const
export type PredictionAction = (typeof PREDICTION_ACTIONS)[number]

export const HORIZONS = ["settlement", "swing"] as const

export const predictionDecisionSchema = z.object({
  symbol: z.string().describe("The market's ticker exactly as listed, e.g. KXNFLGAME-26DEC03KCLAR-LAR."),
  outcome: z.enum(OUTCOMES).describe("The side: yes or no. buy opens that side; sell, adjust_exits and hold name the side you hold."),
  action: z
    .enum(PREDICTION_ACTIONS)
    .describe("buy: open a position on a market you don't hold (never adds). sell: sell the whole position at the bid. adjust_exits: set a take-profit or stop. hold: keep it."),
  probability: z
    .number()
    .describe(
      "Your probability, 0-1, that THIS OUTCOME happens (for outcome no: that the market resolves No). Calibrated: start from the market's price and move only as far as your evidence justifies.",
    ),
  max_price: z.number().nullable().describe("buy only: the most you pay per contract, in dollars (0.01-0.99). null = the current ask."),
  conviction: z.number().describe("1-10: how sure you are that your probability is better than the market's."),
  horizon: z.enum(HORIZONS).describe("settlement: hold until it resolves. swing: sell when the price moves to your take_profit or stop."),
  take_profit: z.number().nullable().describe("Sell when the outcome's bid reaches this price (dollars). null = none."),
  stop: z.number().nullable().describe("Sell when the outcome's bid falls to this price (dollars). null = hold to settlement."),
  thesis: z.string().describe("1-3 sentences: what the market is missing, why now. Cite numbers from the brief or your tools."),
  evidence: z.array(z.string()).describe("2-5 concrete facts with sources, times and numbers."),
})

/** At most this many new positions per answer; anything held may get a decision too. */
export const MAX_NEW_ENTRIES = 4

export const predictionAgentAnswerSchema = z.object({
  decisions: z
    .array(predictionDecisionSchema)
    .describe(
      `Only about what woke you and what you hold: at most ${MAX_NEW_ENTRIES} new positions (buy), plus one decision for each held position that needs one. An empty list is right when no price is wrong.`,
    ),
  ...agentAnswerFields,
})

export type PredictionAgentAnswer = z.infer<typeof predictionAgentAnswerSchema>
export type PredictionDecision = z.infer<typeof predictionDecisionSchema>

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const priceOrNull = (n: number | null) => (n === null || !Number.isFinite(n) ? null : n > 0 && n < 1 ? Math.round(n * 100) / 100 : null)

/**
 * Bounds every decision (probability 0.01–0.99, conviction 1–10, prices inside 0.01–0.99, a stop
 * below and a take-profit above any max price), keeps the first decision per market and side, drops
 * unknown markets, and allows at most MAX_NEW_ENTRIES buys. A buy of the side opposite to one held
 * is dropped too (Alpaca refuses holding both sides of a market).
 */
export const normalizePredictionDecisions = (
  decisions: PredictionAgentAnswer["decisions"],
  ctx: { known: (symbol: string) => boolean; held: (symbol: string) => "yes" | "no" | null },
): { decisions: PredictionDecision[]; dropped: string[] } => {
  const seen = new Set<string>()
  const out: PredictionDecision[] = []
  const dropped: string[] = []
  let entries = 0
  for (const raw of decisions) {
    const symbol = raw.symbol.trim().toUpperCase()
    const key = `${symbol}:${raw.outcome}`
    if (seen.has(key)) continue
    if (!ctx.known(symbol)) {
      dropped.push(`${symbol}: not a market the agent may trade`)
      continue
    }
    const holding = ctx.held(symbol)
    if (raw.action === "buy" && holding) {
      dropped.push(`${symbol}: already holds ${holding}; a buy never adds or flips`)
      continue
    }
    if (raw.action !== "buy" && holding !== raw.outcome) {
      dropped.push(`${symbol}: ${raw.action} on ${raw.outcome}, which isn't held`)
      continue
    }
    seen.add(key)
    if (raw.action === "buy" && ++entries > MAX_NEW_ENTRIES) {
      dropped.push(`${symbol}: more than ${MAX_NEW_ENTRIES} new positions`)
      continue
    }
    const probability = clamp(Number.isFinite(raw.probability) ? raw.probability : 0.5, 0.01, 0.99)
    const maxPrice = priceOrNull(raw.max_price)
    let takeProfit = priceOrNull(raw.take_profit)
    let stop = priceOrNull(raw.stop)
    if (stop !== null && takeProfit !== null && stop >= takeProfit) stop = null
    if (maxPrice !== null && takeProfit !== null && takeProfit <= maxPrice) takeProfit = null
    if (maxPrice !== null && stop !== null && stop >= maxPrice) stop = null
    out.push({
      ...raw,
      symbol,
      probability,
      max_price: maxPrice,
      conviction: clamp(Math.round(Number.isFinite(raw.conviction) ? raw.conviction : 5), 1, 10),
      take_profit: takeProfit,
      stop,
      thesis: raw.thesis.slice(0, 600),
      evidence: raw.evidence.slice(0, 5).map((e) => e.slice(0, 300)),
    })
  }
  return { decisions: out, dropped }
}

/** The Kelly scale for a conviction: 0.75× at 1 to 1.25× at 10. */
export const convictionScale = (conviction: number) => 0.75 + (clamp(conviction, 1, 10) - 1) * (0.5 / 9)
