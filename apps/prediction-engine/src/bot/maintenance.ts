import { errorMessage } from "@mb/engine-kit/log"
import type { AlpacaPosition, EventOutcome } from "@mb/prediction-core/alpaca"
import { planId, type PositionPlanDoc } from "@mb/prediction-core/db"
import { type Quote, sellPrice } from "@mb/prediction-core/markets"
import { marketDay } from "@mb/prediction-core/time"
import { isOpenStatus as isMarketOpen } from "../market/markets"
import { type EngineContext, nowOf, type TradingContext } from "./context"
import type { Execution } from "./execute"
import { cents, money, side } from "./format"
import { isOurs, openOrders, saveOrders, syncOrders } from "./orders"
import { positionOutcome } from "./risk"
import { reconcileCash, settleHeld } from "./settlement"
import { announceFill } from "./trade-updates"

/**
 * Cheap, AI-free upkeep (docs/plans/PREDICTION.md §4.2, §4.7), every minute:
 * - sync orders from Alpaca (fills the execution path didn't wait for: resting orders)
 * - cancel stale orders (on markets that closed or settled; entries without an expiry after a day)
 * - settle held markets Kalshi has a result for, and score the forecast ledger
 * - compare Alpaca's positions with the books: adopt what the bot's own orders bought, report
 *   what they didn't (never touched), drop plans whose position is gone
 * - reconcile settled payouts with Alpaca's activities (every half hour while any is pending)
 *
 * And on every watch-set poll (`checkPlanExits`): the plans' take-profit and stop on the quotes.
 */

const MIN = 60_000
const DAY_MS = 86_400_000
/** A plan whose position is gone is dropped after this grace (a fill on its way). */
const PLAN_GRACE_MS = 10 * MIN
const RECONCILE_EVERY_MS = 30 * MIN

/** Cancels the bot's open orders on markets that closed or settled, and entries without an expiry older than a day. */
export const cancelStaleOrders = async (ctx: TradingContext): Promise<string[]> => {
  const { col, alpaca, markets } = ctx
  if (!alpaca) return []
  const now = nowOf(ctx)
  const notes: string[] = []
  for (const o of await openOrders(col)) {
    if (!isOurs(o.client_order_id)) continue
    const m = markets.get(o.symbol) ?? (await col.markets.findOne({ _id: o.symbol }, { projection: { status: 1, result: 1, close_time: 1 } }))
    const closed = !!m && (!isMarketOpen(m.status) || !!m.result || m.close_time.getTime() <= now.getTime())
    const old = o.role === "entry" && !o.expires_at && now.getTime() - o.created_at.getTime() > DAY_MS
    if (!closed && !old) continue
    try {
      await alpaca.cancelOrder(o._id)
      const fresh = await alpaca.getOrder(o._id).catch(() => null)
      if (fresh) await saveOrders(col, [fresh])
      const why = closed ? "its market closed" : "a day old without an expiry"
      ctx.bus.emit("order.canceled", { order_id: o._id, symbol: o.symbol, reason: why }, { summary: `Canceled ${o.side} ${side(o.outcome)} ${o.symbol}: ${why}`, instrument: o.symbol, level: "debug" })
      notes.push(`canceled ${o.side} ${o.symbol} (${why})`)
    } catch (error) {
      notes.push(`could not cancel ${o._id}: ${errorMessage(error)}`)
    }
  }
  return notes
}

/** Positions Alpaca holds that the books don't know: day they were last reported (in memory: a restart may report once more). */
const reported = new Map<string, string>()

/**
 * Alpaca's positions against the books: a position the bot's own orders bought but has no plan
 * (a resting order that filled) gets one from its decision; one it never bought is reported once a
 * day and left alone; a plan whose position is gone (and whose market hasn't settled) is dropped
 * after a short grace.
 */
export const reconcilePositions = async (ctx: TradingContext, positions: AlpacaPosition[]): Promise<string[]> => {
  const { col, alerts, markets } = ctx
  const now = nowOf(ctx)
  const plans = await col.plans.find().toArray()
  const byId = new Map(plans.map((p) => [p._id, p]))
  const planned = (symbol: string) => plans.find((p) => p.symbol === symbol)?.outcome ?? null
  const notes: string[] = []
  const live = new Set<string>()
  for (const p of positions) {
    const outcome = positionOutcome(p, planned)
    if (outcome) live.add(planId(p.symbol, outcome))
    if (outcome && byId.has(planId(p.symbol, outcome))) continue
    const entry = await col.orders.findOne({ symbol: p.symbol, side: "buy", filled_qty: { $gt: 0 }, ...(outcome ? { outcome } : {}) }, { sort: { created_at: -1 } })
    if (entry && isOurs(entry.client_order_id)) {
      const decision = entry.decision_id ? await col.decisions.findOne({ _id: entry.decision_id }) : null
      const o: EventOutcome = outcome ?? entry.outcome
      const m = markets.get(p.symbol) ?? (await col.markets.findOne({ _id: p.symbol }))
      const plan: PositionPlanDoc = {
        _id: planId(p.symbol, o),
        symbol: p.symbol,
        outcome: o,
        event_ticker: m?.event_ticker ?? decision?.event_ticker ?? p.symbol,
        category: m?.category ?? decision?.category ?? "other",
        title: m?.title ?? decision?.title ?? p.symbol,
        book: decision?.decider === "agent" ? "agent" : "core",
        model: decision?.model ?? null,
        decision_id: decision?._id ?? null,
        entry_probability: decision?.probability ?? null,
        probability: decision?.probability ?? null,
        entry_price: Number(p.avg_entry_price),
        take_profit: null,
        stop: null,
        thesis: decision?.rationale ?? "Adopted: a position the bot's own order opened, with no plan on record.",
        close_time: m?.close_time ?? now,
        opened_at: entry.filled_at ?? now,
        updated_at: now,
        last_review_at: null,
        last_review_price: Number(p.avg_entry_price),
      }
      await col.plans.updateOne({ _id: plan._id }, { $setOnInsert: plan }, { upsert: true })
      live.add(plan._id)
      notes.push(`adopted ${p.symbol} ${o}: the bot's own order, no plan on record`)
      continue
    }
    const day = marketDay(now)
    if (reported.get(p.symbol) !== day) {
      reported.set(p.symbol, day)
      await alerts.send(
        "warning",
        `A position the bot doesn't know: ${p.symbol}`,
        `Alpaca holds ${p.qty} ${p.event_outcome ?? "?"} of ${p.symbol}, which no order of this bot bought. It is reported and left alone: the bot never sells what it didn't buy.`,
        { path: `/markets/${p.symbol}`, key: `unknown-position|${p.symbol}|${day}` },
      )
    }
    notes.push(`unknown position ${p.symbol}: reported, left alone`)
  }
  const open = new Set((await openOrders(col)).filter((o) => o.side === "buy").map((o) => o.symbol))
  for (const plan of plans) {
    if (live.has(plan._id) || open.has(plan.symbol)) continue
    const m = markets.get(plan.symbol) ?? (await col.markets.findOne({ _id: plan.symbol }, { projection: { result: 1, status: 1 } }))
    if (m?.result) continue // settlement's
    if (now.getTime() - plan.updated_at.getTime() < PLAN_GRACE_MS) continue
    await col.plans.deleteOne({ _id: plan._id })
    notes.push(`dropped the plan for ${plan.symbol} ${plan.outcome}: no position at Alpaca`)
  }
  return notes
}

/**
 * Announces fills of resting (gtd) entries the execution path didn't wait for, since `since`: the
 * stream (if it carries them) may already have; announceFill streams each quantity once.
 */
export const announceRestingFills = async (ctx: Pick<TradingContext, "col" | "bus" | "alerts">, since: Date): Promise<number> => {
  const filled = await ctx.col.orders.find({ role: "entry", time_in_force: "gtd", filled_qty: { $gt: 0 }, filled_at: { $gte: since } }).toArray()
  let n = 0
  for (const o of filled) {
    const price = o.filled_avg_price ?? o.limit_price ?? 0
    if (!announceFill(ctx.bus, { id: o._id, symbol: o.symbol, outcome: o.outcome, side: "buy", filled_qty: o.filled_qty, price, qty: o.qty })) continue
    n += 1
    await ctx.col.plans.updateOne({ _id: planId(o.symbol, o.outcome) }, { $set: { entry_price: price, updated_at: new Date() } })
    ctx.bus.emit("position.opened", { symbol: o.symbol, outcome: o.outcome, qty: o.filled_qty, price, decider: o.decider ?? "agent" }, { summary: `Opened ${o.filled_qty} ${side(o.outcome)} on ${o.symbol} at ${cents(price)} (a resting order)`, instrument: o.symbol })
    await ctx.alerts.success(`Bought ${o.filled_qty} ${side(o.outcome)} on ${o.symbol} at ${cents(price)}`, `[paper] A resting order filled: ${money(o.filled_qty * price)}.`, { path: `/markets/${o.symbol}`, key: `buy|${o._id}|${o.filled_qty}` }).catch(() => undefined)
  }
  return n
}

export type MaintenanceState = { lastReconcile: number; lastFillCheck: Date | null }

/** One maintenance pass. `positions` are Alpaca's, just read (null without the broker or when the read failed). */
export const maintain = async (ctx: EngineContext, positions: AlpacaPosition[] | null, state: MaintenanceState): Promise<string[]> => {
  const { col, alpaca, log } = ctx
  const now = nowOf(ctx)
  const notes: string[] = []
  const step = async (name: string, fn: () => Promise<string[] | number | void>) => {
    try {
      const r = await fn()
      if (Array.isArray(r)) notes.push(...r)
    } catch (error) {
      notes.push(`${name} failed: ${errorMessage(error)}`)
      log.warn(`${name} failed`, { error: errorMessage(error) })
    }
  }
  if (alpaca) {
    await step("order sync", () => syncOrders(col, alpaca))
    const since = state.lastFillCheck ?? new Date(now.getTime() - 10 * MIN)
    await step("resting fills", () => announceRestingFills(ctx, since))
    state.lastFillCheck = now
    await step("stale orders", () => cancelStaleOrders(ctx))
  }
  await step("settlement", () => settleHeld(ctx, positions))
  if (alpaca && positions) await step("positions", () => reconcilePositions(ctx, positions))
  if (alpaca && now.getTime() - state.lastReconcile >= RECONCILE_EVERY_MS) {
    state.lastReconcile = now.getTime()
    await step("cash reconciliation", async () => {
      const n = await reconcileCash(ctx)
      return n ? [`${n} settlement payout${n > 1 ? "s" : ""} reconciled with Alpaca`] : []
    })
  }
  return notes
}

/** A plan's exit due at the quote: its take-profit reached or its stop hit (at the outcome's bid). */
export type PlanExit = { plan: PositionPlanDoc; bid: number; reason: string }

export const dueExits = (plans: PositionPlanDoc[], quote: (symbol: string) => Pick<Quote, "yes_bid" | "yes_ask"> | null): PlanExit[] =>
  plans.flatMap((plan) => {
    if (plan.take_profit === null && plan.stop === null) return []
    const q = quote(plan.symbol)
    const bid = q ? sellPrice(q, plan.outcome) : null
    if (bid === null) return []
    if (plan.take_profit !== null && bid >= plan.take_profit - 1e-9) return [{ plan, bid, reason: `take-profit ${cents(plan.take_profit)} reached (bid ${cents(bid)})` }]
    if (plan.stop !== null && bid <= plan.stop + 1e-9) return [{ plan, bid, reason: `stop ${cents(plan.stop)} hit (bid ${cents(bid)})` }]
    return []
  })

/** Plan → when its exit may be tried again after a failure (no buyer, a refusal). */
const exitRetry = new Map<string, number>()
const EXIT_RETRY_MS = 5 * MIN

/** Sells the plans whose take-profit or stop the watch set's quotes reached. Returns notes. */
export const checkPlanExits = async (ctx: Pick<TradingContext, "col" | "quotes" | "now">, exec: Pick<Execution, "exit"> & Partial<Pick<Execution, "alpacaClosed">>): Promise<string[]> => {
  // Outside Alpaca's hours a sale can't fill: the take-profits and stops wait for the open.
  if (await exec.alpacaClosed?.(nowOf(ctx))) return []
  const now = nowOf(ctx).getTime()
  const plans = await ctx.col.plans.find({ $or: [{ take_profit: { $ne: null } }, { stop: { $ne: null } }] }).toArray()
  const notes: string[] = []
  for (const x of dueExits(plans, (s) => ctx.quotes.quote(s, 60_000))) {
    if ((exitRetry.get(x.plan._id) ?? 0) > now) continue
    const d = await exec.exit({ symbol: x.plan.symbol, outcome: x.plan.outcome, reason: x.reason, decider: "rules", triggerKind: "price_move" })
    if (d.status !== "executed") exitRetry.set(x.plan._id, now + EXIT_RETRY_MS)
    else exitRetry.delete(x.plan._id)
    notes.push(`${x.plan.symbol} ${x.plan.outcome}: ${x.reason}: ${d.status}${d.reason ? ` (${d.reason})` : ""}`)
  }
  return notes
}
