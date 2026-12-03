import { agentAnswerFields } from "@mb/core/agent"
import { z } from "zod"
import { OUTCOMES } from "./markets"

/**
 * The prediction agent's answer: buys, each with the agent's own probability, so code can check the
 * edge and size the trade (docs/plans/PREDICTION.md §4.5), plus the watches, notes and reply every
 * bot's answer has. The agent only buys: every position is held until its market settles and the bot
 * never sells (the owner's rule since 2026-12-03), so there is no sale, exit or hold to decide.
 *
 * A decision states both probabilities, `p_yes` and `p_no`, each named by its side, after its
 * reasoning and before its side (the model writes the fields in order): a slip in any one field then
 * contradicts the others, which code checks. On 2026-12-03 a decision with one probability, of its
 * own side, argued for Yes at 97.8% and answered No at 97.8%; with `p_yes` alone, the model wrote "my
 * p_yes for No is 66%". The schema avoids numeric bounds (the grammar and some providers dislike
 * them); `normalizePredictionDecisions` enforces them.
 */

export const predictionDecisionSchema = z.object({
  symbol: z.string().describe("The market's ticker exactly as listed, e.g. KXNFLGAME-26DEC03KCLAR-LAR. Never one you hold."),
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
  outcome: z.enum(OUTCOMES).describe("The side to buy: the one whose own probability beats its price. yes when p_yes is above the Yes price, no when p_no is above the No price."),
  max_price: z.number().nullable().describe("The most you pay per contract of that side, in dollars (0.01-0.99). null = the current ask."),
  conviction: z.number().describe("1-10: how sure you are that your probability is better than the market's."),
})

/** At most this many buys per answer. */
export const MAX_NEW_ENTRIES = 4

export const predictionAgentAnswerSchema = z.object({
  decisions: z
    .array(predictionDecisionSchema)
    .describe(
      `Buys only, about what woke you: at most ${MAX_NEW_ENTRIES}, each of one side of a market you don't hold. Positions are held until they settle (the bot never sells), so a market you hold needs no decision. An empty list is right when no price is wrong.`,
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
 * Bounds every buy (p_yes and p_no 0.01–0.99, conviction 1–10, a max price inside 0.01–0.99) and adds
 * the probability of its side (p_yes for Yes, p_no for No). Drops: unknown markets; a market already
 * held (the bot never adds, sells or flips, and Alpaca refuses holding both sides); a second decision
 * on the same market; a buy whose p_yes and p_no don't add to 1 (its side is unclear); and buys past
 * MAX_NEW_ENTRIES.
 */
export const normalizePredictionDecisions = (
  decisions: PredictionAgentAnswer["decisions"],
  ctx: { known: (symbol: string) => boolean; held: (symbol: string) => "yes" | "no" | null },
): { decisions: NormalizedDecision[]; dropped: string[] } => {
  const seen = new Set<string>()
  const out: NormalizedDecision[] = []
  const dropped: string[] = []
  for (const raw of decisions) {
    const symbol = raw.symbol.trim().toUpperCase()
    if (!ctx.known(symbol)) {
      dropped.push(`${symbol}: not a market the agent may trade`)
      continue
    }
    const holding = ctx.held(symbol)
    if (holding) {
      dropped.push(`${symbol}: already holds ${holding}, which waits for its settlement; the bot never adds, sells or flips`)
      continue
    }
    if (seen.has(symbol)) continue
    seen.add(symbol)
    if (!(Math.abs(raw.p_yes + raw.p_no - 1) <= PAIR_TOLERANCE)) {
      dropped.push(`${symbol}: p_yes ${raw.p_yes} and p_no ${raw.p_no} don't add to 1, so the side is unclear; nothing bought`)
      continue
    }
    if (out.length >= MAX_NEW_ENTRIES) {
      dropped.push(`${symbol}: more than ${MAX_NEW_ENTRIES} new positions`)
      continue
    }
    const pYes = clamp(Number.isFinite(raw.p_yes) ? raw.p_yes : 0.5, 0.01, 0.99)
    const pNo = clamp(Number.isFinite(raw.p_no) ? raw.p_no : 0.5, 0.01, 0.99)
    out.push({
      symbol,
      thesis: raw.thesis.slice(0, 600),
      evidence: raw.evidence.slice(0, 5).map((e) => e.slice(0, 300)),
      p_yes: pYes,
      p_no: pNo,
      outcome: raw.outcome,
      probability: raw.outcome === "yes" ? pYes : pNo,
      max_price: priceOrNull(raw.max_price),
      conviction: clamp(Math.round(Number.isFinite(raw.conviction) ? raw.conviction : 5), 1, 10),
    })
  }
  return { decisions: out, dropped }
}

/** The Kelly scale for a conviction: 0.75× at 1 to 1.25× at 10. */
export const convictionScale = (conviction: number) => 0.75 + (clamp(conviction, 1, 10) - 1) * (0.5 / 9)
