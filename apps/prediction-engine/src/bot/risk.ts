import type { AlpacaAccount, AlpacaPosition, EventOutcome } from "@mb/prediction-core/alpaca"
import type { Category } from "@mb/prediction-core/markets"
import { roundTo } from "@mb/prediction-core/math"
import type { Settings } from "@mb/prediction-core/settings"
import type { Collections } from "../db/mongo"

/**
 * Deterministic risk state (docs/plans/PREDICTION.md §4.6). The agent is told these numbers, and
 * the execution path enforces them no matter what any decider asks for.
 *
 * Event contracts are cash only: sizes come from `cash` (Alpaca's `buying_power` reads twice the
 * cash, the stock margin multiplier), less the reserve. Equity counts the payouts Kalshi has
 * settled that Alpaca hasn't paid yet (up to 24 hours late, §4.7), so a won position never looks
 * like a loss in the meantime. The day is New York's, measured from the equity at its start.
 */

export type RiskState = {
  equity: number
  cash: number
  /** Settled payouts Alpaca hasn't paid yet (counted in equity). */
  pending_payout_usd: number
  start_of_day_equity: number
  day_pnl: number
  day_pnl_pct: number
  total_return_pct: number
  reserve_usd: number
  /** Cash less the reserve: the most new entries may spend. */
  deployable_cash: number
  open_positions: number
  max_open_positions: number
  orders_today: number
  orders_left: number
  daily_loss_hit: boolean
  new_entries_allowed: boolean
  notes: string[]
}

export const computeRiskState = (a: {
  account: Pick<AlpacaAccount, "equity" | "cash" | "last_equity">
  openPositions: number
  ordersToday: number
  pendingPayoutUsd?: number
  /** The equity at the start of the New York day (null: Alpaca's last_equity). */
  dayStartEquity?: number | null
  settings: Settings
}): RiskState => {
  const r = a.settings.risk
  const pending = a.pendingPayoutUsd ?? 0
  const equity = Number(a.account.equity) + pending
  const cash = Number(a.account.cash)
  const start = a.dayStartEquity ?? (Number(a.account.last_equity) || equity)
  const dayPnl = equity - start
  const dayPnlPct = start > 0 ? (dayPnl / start) * 100 : 0
  const starting = a.settings.account.starting_capital
  const reserve = (equity * r.cash_reserve_pct) / 100
  const deployable = Math.max(0, cash - reserve)
  const dailyLoss = dayPnlPct <= -r.max_daily_loss_pct
  const ordersLeft = Math.max(0, r.max_orders_per_day - a.ordersToday)
  const notes: string[] = []
  if (dailyLoss) notes.push(`DAILY LOSS LIMIT: day P&L ${dayPnlPct.toFixed(2)}% ≤ −${r.max_daily_loss_pct}%. No new entries until the New York day ends; exits only.`)
  if (ordersLeft === 0) notes.push(`Daily order limit (${r.max_orders_per_day}) reached: no new entries today.`)
  if (a.openPositions >= r.max_open_positions) notes.push(`Max open positions (${r.max_open_positions}) reached: sell one before buying another.`)
  if (deployable <= 0) notes.push(`No deployable cash: $${cash.toFixed(2)} cash, $${reserve.toFixed(2)} reserve.`)
  return {
    equity: roundTo(equity, 2),
    cash: roundTo(cash, 2),
    pending_payout_usd: roundTo(pending, 2),
    start_of_day_equity: roundTo(start, 2),
    day_pnl: roundTo(dayPnl, 2),
    day_pnl_pct: roundTo(dayPnlPct, 2),
    total_return_pct: starting > 0 ? roundTo(((equity - starting) / starting) * 100, 2) : 0,
    reserve_usd: roundTo(reserve, 2),
    deployable_cash: roundTo(deployable, 2),
    open_positions: a.openPositions,
    max_open_positions: r.max_open_positions,
    orders_today: a.ordersToday,
    orders_left: ordersLeft,
    daily_loss_hit: dailyLoss,
    new_entries_allowed: !dailyLoss && ordersLeft > 0 && a.openPositions < r.max_open_positions && deployable > 0,
    notes,
  }
}

/** What the book has at stake, by market, event and category (cost of positions plus open buy orders). */
export type Exposure = { byMarket: Map<string, number>; byEvent: Map<string, number>; byCategory: Map<Category, number>; total: number }

export const exposureOf = (items: { symbol: string; cost: number }[], marketOf: (symbol: string) => { event_ticker: string; category: Category } | null | undefined): Exposure => {
  const out: Exposure = { byMarket: new Map(), byEvent: new Map(), byCategory: new Map(), total: 0 }
  const add = <K>(m: Map<K, number>, k: K, v: number) => m.set(k, (m.get(k) ?? 0) + v)
  for (const { symbol, cost } of items) {
    if (!(cost > 0)) continue
    const m = marketOf(symbol)
    add(out.byMarket, symbol, cost)
    add(out.byEvent, m?.event_ticker ?? symbol, cost)
    add(out.byCategory, m?.category ?? "other", cost)
    out.total += cost
  }
  return out
}

/** A position's side: Alpaca's `event_outcome`, else the side the books hold (a plan), else null. */
export const positionOutcome = (p: Pick<AlpacaPosition, "symbol" | "event_outcome">, planned?: (symbol: string) => EventOutcome | null): EventOutcome | null =>
  p.event_outcome === "yes" || p.event_outcome === "no" ? p.event_outcome : (planned?.(p.symbol) ?? null)

/** Settlements Alpaca hasn't paid yet: settled in the last 3 days, not reconciled, and the position gone from Alpaca. */
export const pendingPayouts = async (col: Pick<Collections, "settlements">, heldSymbols: ReadonlySet<string>, now = new Date()): Promise<number> => {
  const rows = await col.settlements
    .find({ cash_reconciled_at: null, payout_usd: { $gt: 0 }, settled_at: { $gte: new Date(now.getTime() - 3 * 86_400_000) } }, { projection: { symbol: 1, payout_usd: 1 } })
    .toArray()
  return roundTo(
    rows.filter((r) => !heldSymbols.has(r.symbol)).reduce((s, r) => s + r.payout_usd, 0),
    2,
  )
}

/** Where each New York day's starting equity is kept (`engine:day_start:<day>`, a week). */
export const DAY_START_KEY = "engine:day_start"
export const dayStartKey = (day: string) => `${DAY_START_KEY}:${day}`

/** The recorded starting equity of `day`, or null. */
export const readDayStart = async (col: Pick<Collections, "cache">, day: string): Promise<number | null> => {
  const data = (await col.cache.findOne({ _id: dayStartKey(day) }))?.data as { equity: number } | undefined
  return data && Number.isFinite(data.equity) ? data.equity : null
}

/**
 * The equity at the start of `day`: the value recorded for it, else `fallback`, which is recorded
 * too unless `record` is false. The engine's account refresh records it: the current equity when
 * the process saw the day turn, Alpaca's last_equity after a restart later in the day. The
 * execution path only reads.
 */
export const dayStartEquity = async (col: Pick<Collections, "cache">, day: string, fallback: number, now = new Date(), { record = true }: { record?: boolean } = {}): Promise<number> => {
  const known = await readDayStart(col, day)
  if (known !== null) return known
  if (record) await col.cache.updateOne({ _id: dayStartKey(day) }, { $setOnInsert: { data: { day, equity: fallback }, fetched_at: now, expires_at: new Date(now.getTime() + 7 * 86_400_000) } }, { upsert: true })
  return fallback
}
