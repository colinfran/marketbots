import type { EventOutcome } from "@mb/prediction-core/alpaca"
import type { PositionPlanDoc } from "@mb/prediction-core/db"
import { FEE_PER_CONTRACT, type Quote, round4, sellPrice } from "@mb/prediction-core/markets"
import type { ExitSettings } from "@mb/prediction-core/settings"
import { nowOf, type TradingContext } from "./context"
import type { Execution } from "./execute"
import { cents, pct, side } from "./format"

/**
 * The cut-loss rule (the owner's, 2026-12-08). Positions are held until their market settles, except
 * one the market has all but ruled out: that one is sold for what's left rather than held to $0.
 * Every watch-set poll (15 s), for every plan, core's and agent's alike, on Kalshi's quote:
 *
 *   - the side held is bid at or below `exit.max_bid` (the market gives it that chance or less),
 *   - and at or below `exit.max_share_of_cost` of what the position cost (it has lost that much),
 *   - and the sale recovers at least `exit.min_recovery` a contract after the fee,
 *   - all three for `exit.confirm_minutes` in a row.
 *
 * Then `Execution.exit` sells it (decider "rules"), checking the same three on Alpaca's bid, the
 * price the sale gets. A market the rule sold is never bought again.
 *
 * Why these numbers: replayed minute by minute over the 67 core positions of Dec 3–7, the rule came
 * out about $4,800 ahead of holding them all to settlement and sold one position that went on to win
 * (−$85); nearby thresholds did about as well ($3,600 to $5,000). Looser ones (bids up to 25–30¢, or
 * a fall of only a third) sold winners worth up to $7,500. A long shot bought at 9–12¢ is never sold
 * by it: by the time its market has ruled it out it's bid at 1–3¢, and the 2¢ fee leaves nothing.
 */

/** The rule's verdict on one position at one quote: due, with the bid and why; or not, with why not. */
export type CutLossVerdict = { due: true; bid: number; reason: string } | { due: false; why: string }

/** Whether a position bought at `cost` (per contract, before the fee) is lost enough to sell at `bid`. */
export const cutLossVerdict = (outcome: EventOutcome, cost: number | null, bid: number | null, s: ExitSettings): CutLossVerdict => {
  if (bid === null) return { due: false, why: `no ${side(outcome)} bid` }
  if (cost === null || !(cost > 0)) return { due: false, why: "cost unknown" }
  const recovery = round4(bid - FEE_PER_CONTRACT)
  if (bid > s.max_bid + 1e-9) return { due: false, why: `${side(outcome)} bid ${cents(bid)} is above ${cents(s.max_bid)}` }
  if (bid > cost * s.max_share_of_cost + 1e-9) return { due: false, why: `${side(outcome)} bid ${cents(bid)} is above ${pct(s.max_share_of_cost)} of the ${cents(cost)} paid` }
  if (recovery < s.min_recovery - 1e-9) return { due: false, why: `${cents(bid)} less the ${cents(FEE_PER_CONTRACT)} fee recovers ${cents(recovery)}, under ${cents(s.min_recovery)}: nothing worth selling for` }
  return {
    due: true,
    bid,
    reason: `cut loss: the market gives ${side(outcome)} ${pct(bid)} (bid ${cents(bid)}, ${cents(cost)} paid); selling recovers ${cents(recovery)} a contract after the fee rather than holding it to $0`,
  }
}

const MIN = 60_000
/** A sale that failed (no buyer, Alpaca's bid didn't confirm) is tried again after this long. */
const RETRY_MS = 5 * MIN

export type CutLossDeps = {
  ctx: Pick<TradingContext, "col" | "quotes" | "settings" | "now" | "log">
  exec: Pick<Execution, "exit"> & Partial<Pick<Execution, "alpacaClosed">>
}

export class CutLosses {
  /** Plan id → when the rule first found it due (the confirmation counts from then). */
  private readonly dueSince = new Map<string, number>()
  /** Plan id → when a failed sale may be tried again. */
  private readonly retryAt = new Map<string, number>()

  constructor(private readonly d: CutLossDeps) {}

  /** Checks every plan against the latest quotes; sells those due and confirmed. Returns notes. */
  async check(): Promise<string[]> {
    const { ctx, exec } = this.d
    const s = ctx.settings.current.exit
    const now = nowOf(ctx)
    const t = now.getTime()
    if (!s.cut_losses) {
      this.dueSince.clear()
      return []
    }
    const plans: PositionPlanDoc[] = await ctx.col.plans.find({}).toArray()
    const live = new Set(plans.map((p) => p._id))
    for (const id of this.dueSince.keys()) if (!live.has(id)) this.dueSince.delete(id)
    for (const id of this.retryAt.keys()) if (!live.has(id)) this.retryAt.delete(id)
    const due: { plan: PositionPlanDoc; reason: string }[] = []
    for (const plan of plans) {
      if (plan.close_time.getTime() <= t) continue
      const q: Pick<Quote, "yes_bid" | "yes_ask"> | null = ctx.quotes.quote(plan.symbol, MIN)
      const v = cutLossVerdict(plan.outcome, plan.entry_price, q ? sellPrice(q, plan.outcome) : null, s)
      if (!v.due) {
        this.dueSince.delete(plan._id)
        continue
      }
      const since = this.dueSince.get(plan._id) ?? t
      this.dueSince.set(plan._id, since)
      if (t - since < s.confirm_minutes * MIN) continue
      if ((this.retryAt.get(plan._id) ?? 0) > t) continue
      due.push({ plan, reason: v.reason })
    }
    if (!due.length) return []
    // Outside Alpaca's hours a sale can't fill: what's due waits for the open, still confirmed.
    if (await exec.alpacaClosed?.(now)) return []
    const notes: string[] = []
    for (const { plan, reason } of due) {
      const d = await exec.exit({ symbol: plan.symbol, outcome: plan.outcome, reason, decider: "rules", cutLoss: true, probability: plan.probability, triggerKind: "price_move" })
      if (d.status === "executed") {
        this.dueSince.delete(plan._id)
        this.retryAt.delete(plan._id)
      } else this.retryAt.set(plan._id, t + RETRY_MS)
      notes.push(`${plan.symbol} ${plan.outcome}: ${d.status}: ${d.reason ?? reason}`)
    }
    return notes
  }
}
