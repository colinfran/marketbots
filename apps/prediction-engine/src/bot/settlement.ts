import { errorMessage } from "@mb/engine-kit/log"
import type { AlpacaPosition, EventOutcome } from "@mb/prediction-core/alpaca"
import { planId, type PositionPlanDoc, type SettlementDoc } from "@mb/prediction-core/db"
import { realizedTrades } from "@mb/prediction-core/fills"
import type { KalshiMarket } from "@mb/prediction-core/kalshi"
import { FEE_PER_CONTRACT, round2 } from "@mb/prediction-core/markets"
import { marketDay } from "@mb/prediction-core/time"
import { kalshiResult, type MarketResult } from "../market/markets"
import { nowOf, type TradingContext } from "./context"
import { money, side } from "./format"
import { resolveForecasts } from "./ledger"
import { loadFills } from "./orders"
import { positionOutcome } from "./risk"

/**
 * Settlement and reconciliation (docs/plans/PREDICTION.md §4.7). Each minute, held markets (and the
 * markets of open forecasts whose close has passed) are read from Kalshi; one with a result is
 * settled in the books at once: the payout ($1 a contract on the right side, a split or fair price
 * for a void market), a `settlements` document (`cost_usd` the price paid, `fees_usd` apart,
 * `pnl_usd` net of both; a void market is neither won nor lost), `position.settled`, Won or
 * Lost on Discord, the forecast ledger scored, the plan deleted.
 *
 * Alpaca pays the payout as a non-trade activity up to 24 hours later; `reconcileCash` marks the
 * settlement once that activity shows up. A position that disappears from Alpaca after its market
 * settled is expected, not a mismatch. A position Alpaca holds and the books don't know is reported
 * (maintenance), never touched.
 */

/** At most this many forecast markets checked per pass. */
const FORECAST_BATCH = 100

/** What one contract of `outcome` paid. A void market without a value pays back the entry price (`refund`). */
export const payoutPerContract = (r: MarketResult, outcome: EventOutcome, refund: number): number => {
  if (r.value === "yes") return outcome === "yes" ? 1 : 0
  if (r.value === "no") return outcome === "no" ? 1 : 0
  if (r.yes_payout === null) return refund
  return outcome === "yes" ? r.yes_payout : round2(1 - r.yes_payout)
}

type Held = { symbol: string; outcome: EventOutcome; plan: PositionPlanDoc | null; position: AlpacaPosition | null }

/** Settles every held market Kalshi has a result for; resolves the forecasts of settled markets. Returns notes. */
export const settleHeld = async (ctx: TradingContext, positions: AlpacaPosition[] | null): Promise<string[]> => {
  const { col, kalshi, log } = ctx
  const now = nowOf(ctx)
  const plans = await col.plans.find().toArray()
  const held = new Map<string, Held>()
  for (const plan of plans) held.set(plan._id, { symbol: plan.symbol, outcome: plan.outcome, plan, position: null })
  const planned = (symbol: string) => plans.find((p) => p.symbol === symbol)?.outcome ?? null
  for (const p of positions ?? []) {
    const outcome = positionOutcome(p, planned)
    if (!outcome) continue
    const key = planId(p.symbol, outcome)
    const h = held.get(key)
    if (h) h.position = p
    else held.set(key, { symbol: p.symbol, outcome, plan: null, position: p })
  }
  const forecastSymbols = await col.forecasts.distinct("symbol", { result: null, close_time: { $lt: now } })
  const tickers = [...new Set([...[...held.values()].map((h) => h.symbol), ...forecastSymbols.slice(0, FORECAST_BATCH)])]
  if (!tickers.length) return []
  const markets = new Map<string, KalshiMarket>((await kalshi.marketsByTickers(tickers)).map((k) => [k.ticker, k]))
  const notes: string[] = []

  for (const h of held.values()) {
    const k = markets.get(h.symbol)
    const result = k ? kalshiResult(k) : null
    if (!k || !result) continue
    try {
      const note = await settleOne(ctx, h, result, now)
      if (note) notes.push(note)
    } catch (error) {
      notes.push(`settling ${h.symbol} failed: ${errorMessage(error)}`)
      log.warn("settlement failed", { symbol: h.symbol, error: errorMessage(error) })
    }
  }
  // Forecasts on markets the bot no longer holds (sold before the result) are scored too.
  for (const symbol of forecastSymbols) {
    const k = markets.get(symbol)
    const result = k ? kalshiResult(k) : null
    if (result) await resolveForecasts(col, symbol, result.value, now)
  }
  return notes
}

const settleOne = async (ctx: TradingContext, h: Held, result: MarketResult, now: Date): Promise<string | null> => {
  const { col, bus, alerts, markets } = ctx
  const id = planId(h.symbol, h.outcome)
  const m = markets.get(h.symbol) ?? (await col.markets.findOne({ _id: h.symbol }))
  const settled = { result: { value: result.value, at: now }, status: "settled" }
  await col.markets.updateOne({ _id: h.symbol }, { $set: settled })
  const live = markets.get(h.symbol)
  if (live) Object.assign(live, settled)
  const done = await col.settlements.findOne({ _id: id }, { projection: { _id: 1 } })
  if (done) {
    await col.plans.deleteOne({ _id: id })
    return null
  }

  // What is still held, from the fills (first in first out, fees on every contract bought).
  const fills = await loadFills(col, { symbol: h.symbol, outcome: h.outcome })
  const open = realizedTrades(fills).open.get(id)
  let qty = open?.qty ?? 0
  let cost = open?.cost ?? 0
  if (!qty && h.position) {
    // A position the books have no fills for (adopted): Alpaca's average price.
    qty = Math.floor(Number(h.position.qty))
    cost = round2(qty * (Number(h.position.avg_entry_price) + FEE_PER_CONTRACT))
  }
  if (qty <= 0) {
    await col.plans.deleteOne({ _id: id })
    await resolveForecasts(col, h.symbol, result.value, now)
    return `${h.symbol}: settled ${result.value}, nothing left held`
  }
  // `cost` came with the fee on every contract bought: the settlement keeps the price paid and the fees apart.
  const fees = round2(qty * FEE_PER_CONTRACT)
  const paid = round2(cost - fees)
  const each = payoutPerContract(result, h.outcome, paid / qty)
  const payout = round2(qty * each)
  const pnl = round2(payout - paid - fees)
  // A void market is neither won nor lost.
  const won = result.value !== "void" && each >= 1
  const doc: SettlementDoc = {
    _id: id,
    symbol: h.symbol,
    outcome: h.outcome,
    event_ticker: m?.event_ticker ?? h.plan?.event_ticker ?? h.symbol,
    category: m?.category ?? h.plan?.category ?? "other",
    title: m?.title ?? h.plan?.title ?? h.symbol,
    book: h.plan?.book ?? "core",
    model: h.plan?.model ?? null,
    result: result.value,
    won,
    qty,
    cost_usd: paid,
    fees_usd: fees,
    payout_usd: payout,
    pnl_usd: pnl,
    settled_at: now,
    trading_day: marketDay(now),
    // Nothing to wait for when nothing is paid.
    cash_reconciled_at: payout > 0 ? null : now,
  }
  await col.settlements.insertOne(doc)
  await col.plans.deleteOne({ _id: id })
  await resolveForecasts(col, h.symbol, result.value, now)
  bus.emit(
    "position.settled",
    { symbol: h.symbol, outcome: h.outcome, result: result.value, won, qty, payout_usd: payout, pnl_usd: pnl },
    { summary: `${doc.title}: settled ${result.value}. ${result.value === "void" ? "Void" : won ? "Won" : "Lost"}: ${pnl >= 0 ? "+" : "−"}${money(Math.abs(pnl))} on ${qty} ${side(h.outcome)}`, instrument: h.symbol },
  )
  const headline = result.value === "void" ? `Settled void: ${pnl >= 0 ? "+" : "−"}${money(Math.abs(pnl))}` : won ? `Won ${money(payout)}` : `Lost ${money(paid + fees)}`
  await alerts
    .success(`${headline} on "${doc.title}"`, `[paper] ${qty} ${side(h.outcome)}, cost ${money(paid)} and ${money(fees)} in fees; ${result.value === "void" ? "a void market" : `resolved ${side(result.value)}`}. P&L ${pnl >= 0 ? "+" : "−"}${money(Math.abs(pnl))}.`, {
      path: `/markets/${h.symbol}`,
      key: `settled|${id}`,
    })
    .catch(() => undefined)
  return `${h.symbol}: settled ${result.value}, ${result.value === "void" ? "void" : won ? "won" : "lost"} (P&L ${pnl})`
}

/** Activity types already logged (to learn the settlement activity's name: it's undocumented). */
const seenTypes = new Set<string>()

/**
 * Marks settlements whose payout Alpaca has paid: a non-trade activity naming the market (by its
 * symbol or in its description) after the settlement. Settlements older than 3 days without one
 * stay unreconciled (the dashboard shows it). Returns how many it marked.
 */
export const reconcileCash = async (ctx: Pick<TradingContext, "col" | "alpaca" | "log" | "now">): Promise<number> => {
  const { col, alpaca, log } = ctx
  if (!alpaca) return 0
  const now = nowOf(ctx)
  const open = await col.settlements.find({ cash_reconciled_at: null, settled_at: { $gte: new Date(now.getTime() - 3 * 86_400_000) } }).toArray()
  if (!open.length) return 0
  const oldest = Math.min(...open.map((s) => s.settled_at.getTime()))
  const activities = await alpaca.getActivities({ after: new Date(oldest - 3_600_000).toISOString(), direction: "asc", page_size: 100 })
  let marked = 0
  for (const a of activities) {
    if (a.activity_type === "FILL") continue
    if (!seenTypes.has(a.activity_type)) {
      seenTypes.add(a.activity_type)
      log.info("Alpaca non-trade activity", { type: a.activity_type, symbol: a.symbol ?? null, description: a.description?.slice(0, 200) ?? null, net_amount: a.net_amount ?? null })
    }
  }
  for (const s of open) {
    const hit = activities.find((a) => a.activity_type !== "FILL" && (a.symbol === s.symbol || (a.description ?? "").includes(s.symbol)))
    if (!hit) continue
    const at = new Date(hit.transaction_time ?? hit.date ?? now)
    await col.settlements.updateOne({ _id: s._id }, { $set: { cash_reconciled_at: Number.isFinite(at.getTime()) ? at : now } })
    marked += 1
  }
  return marked
}
