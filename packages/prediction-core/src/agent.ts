import { agentAnswerFields } from "@mb/core/agent"
import { z } from "zod"
import { OUTCOMES } from "./markets"

/**
 * The prediction agent's answer: decisions about markets, each with the agent's own probability, so
 * code can check the edge and size the trade (docs/plans/PREDICTION.md §4.5), plus the watches,
 * notes and reply every bot's answer has. A decision states both probabilities, `p_yes` and
 * `p_no`, each named by its side, after its reasoning and before its side (the model writes the
 * fields in order): a slip in any one field then contradicts the others, which code checks. On
 * 2026-12-03 a decision with one probability, of its own side, argued for Yes at 97.8% and answered
 * No at 97.8%; with `p_yes` alone, the model wrote "my p_yes for No is 66%". The schema avoids numeric bounds (the grammar and some
 * providers dislike them); `normalizePredictionDecisions` enforces them.
 */

export const PREDICTION_ACTIONS = ["buy", "sell", "adjust_exits", "hold"] as const
export type PredictionAction = (typeof PREDICTION_ACTIONS)[number]

export const HORIZONS = ["settlement", "swing"] as const

export const predictionDecisionSchema = z.object({
  symbol: z.string().describe("The market's ticker exactly as listed, e.g. KXNFLGAME-26DEC03KCLAR-LAR."),
  thesis: z
    .string()
    .describe("1-3 sentences, written before you choose a side: what the market is missing, why now, and so which side is cheap. Cite numbers from the brief or your tools."),
  evidence: z.array(z.string()).describe("2-5 concrete facts with sources, times and numbers."),
  p_yes: z
    .number()
    .describe(
      'Your probability, 0-1, that the market resolves YES ("97.8% Yes" is 0.978). Calibrated: start from the Yes price and move only as far as your evidence justifies.',
    ),
  p_no: z.number().describe("Your probability, 0-1, that the market resolves NO. p_yes + p_no = 1."),
  outcome: z
    .enum(OUTCOMES)
    .describe("The side. buy opens it, and must be the side whose own probability beats its price: yes when p_yes is above the Yes price, no when p_no is above the No price. sell, adjust_exits and hold act on the side you hold."),
  action: z
    .enum(PREDICTION_ACTIONS)
    .describe("buy: open a position on a market you don't hold (never adds). sell: sell the whole position at the bid. adjust_exits: set a take-profit or stop. hold: keep it."),
  max_price: z.number().nullable().describe("buy only: the most you pay per contract of that side, in dollars (0.01-0.99). null = the current ask."),
  conviction: z.number().describe("1-10: how sure you are that your probability is better than the market's."),
  horizon: z.enum(HORIZONS).describe("settlement: hold until it resolves. swing: sell when the price moves to your take_profit or stop."),
  take_profit: z.number().nullable().describe("Sell when the bid of the side you hold reaches this price (dollars). null = none."),
  stop: z.number().nullable().describe("Sell when the bid of the side you hold falls to this price (dollars). null = hold to settlement."),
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
/** A normalized decision: also the probability of its side (p_yes for Yes, p_no for No), as code checks and sizes it. */
export type NormalizedDecision = PredictionDecision & { probability: number }

/** How far p_yes + p_no may stray from 1 before a buy's side is unclear. */
export const PAIR_TOLERANCE = 0.03

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
const priceOrNull = (n: number | null) => (n === null || !Number.isFinite(n) ? null : n > 0 && n < 1 ? Math.round(n * 100) / 100 : null)

/**
 * Bounds every decision (p_yes and p_no 0.01–0.99, conviction 1–10, prices inside 0.01–0.99, a stop
 * below and a take-profit above any max price) and adds the probability of its side (p_yes for Yes,
 * p_no for No). A buy whose p_yes and p_no don't add to 1 is dropped: its side is unclear. A sale, an
 * exit change or a hold acts on the side held, whatever side it names; one on a market not held is
 * dropped. Keeps
 * the first decision per market and side, drops unknown markets, and allows at most MAX_NEW_ENTRIES
 * buys. A buy on a market already held is dropped too (the bot never adds, and Alpaca refuses holding
 * both sides of a market).
 */
export const normalizePredictionDecisions = (
  decisions: PredictionAgentAnswer["decisions"],
  ctx: { known: (symbol: string) => boolean; held: (symbol: string) => "yes" | "no" | null },
): { decisions: NormalizedDecision[]; dropped: string[] } => {
  const seen = new Set<string>()
  const out: NormalizedDecision[] = []
  const dropped: string[] = []
  let entries = 0
  for (const raw of decisions) {
    const symbol = raw.symbol.trim().toUpperCase()
    if (!ctx.known(symbol)) {
      dropped.push(`${symbol}: not a market the agent may trade`)
      continue
    }
    const holding = ctx.held(symbol)
    if (raw.action === "buy" && holding) {
      dropped.push(`${symbol}: already holds ${holding}; a buy never adds or flips`)
      continue
    }
    if (raw.action !== "buy" && !holding) {
      dropped.push(`${symbol}: ${raw.action}, but nothing is held on this market`)
      continue
    }
    // A held market has one side: a sale, an exit change or a hold acts on it, whatever side the
    // answer names (the model slips on that word: a hold of a Yes position at p_yes 0.998 named No).
    const outcome = raw.action === "buy" ? raw.outcome : holding!
    const key = `${symbol}:${outcome}`
    if (seen.has(key)) continue
    seen.add(key)
    if (raw.action === "buy" && !(Math.abs(raw.p_yes + raw.p_no - 1) <= PAIR_TOLERANCE)) {
      dropped.push(`${symbol}: p_yes ${raw.p_yes} and p_no ${raw.p_no} don't add to 1, so the side is unclear; nothing bought`)
      continue
    }
    if (raw.action === "buy" && ++entries > MAX_NEW_ENTRIES) {
      dropped.push(`${symbol}: more than ${MAX_NEW_ENTRIES} new positions`)
      continue
    }
    const pYes = clamp(Number.isFinite(raw.p_yes) ? raw.p_yes : 0.5, 0.01, 0.99)
    const pNo = clamp(Number.isFinite(raw.p_no) ? raw.p_no : 0.5, 0.01, 0.99)
    const maxPrice = priceOrNull(raw.max_price)
    let takeProfit = priceOrNull(raw.take_profit)
    let stop = priceOrNull(raw.stop)
    if (stop !== null && takeProfit !== null && stop >= takeProfit) stop = null
    if (maxPrice !== null && takeProfit !== null && takeProfit <= maxPrice) takeProfit = null
    if (maxPrice !== null && stop !== null && stop >= maxPrice) stop = null
    out.push({
      ...raw,
      symbol,
      outcome,
      p_yes: pYes,
      p_no: pNo,
      probability: outcome === "yes" ? pYes : pNo,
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
