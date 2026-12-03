import type { Book, DailyStatsDoc } from "@mb/prediction-core/db"
import { realizedTrades } from "@mb/prediction-core/fills"
import { type Category, FEE_PER_CONTRACT, round2 } from "@mb/prediction-core/markets"
import { addDays, marketTime } from "@mb/prediction-core/time"
import { nowOf, type TradingContext } from "./context"
import { loadFills } from "./orders"

/**
 * The New York day's record (the journal's day, docs/plans/PREDICTION.md §6): equity at its start
 * and end, its P&L, the fills, the settlements won and lost, the fees, and the realized P&L by
 * category and by book (the core's models or the agent), with the best and the worst market.
 * Written once, after New York midnight, by maintenance.
 */

type Tally = { pnl: number; settled: number; won: number }

const add = <K extends string>(m: Partial<Record<K, Tally>>, k: K, pnl: number, settled: boolean, won: boolean) => {
  const t = (m[k] ??= { pnl: 0, settled: 0, won: 0 })
  t.pnl = round2(t.pnl + pnl)
  if (settled) t.settled += 1
  if (won) t.won += 1
}

export const recordDailyStats = async (ctx: Pick<TradingContext, "col" | "bus" | "settings" | "markets" | "now">, day: string, equity: { start: number; end: number }): Promise<DailyStatsDoc> => {
  const { col, bus, settings } = ctx
  const from = marketTime(day, "00:00")
  const to = marketTime(addDays(day, 1), "00:00")
  const inDay = (d: Date) => d >= from && d < to
  const [fills, settlements] = await Promise.all([loadFills(col), col.settlements.find().toArray()])
  const today = fills.filter((f) => inDay(f.at))
  const daySettlements = settlements.filter((s) => s.trading_day === day)
  // Sales' realized P&L, first in first out, with every earlier settlement closing its lots.
  const { closed } = realizedTrades(
    fills,
    settlements.map((s) => ({ symbol: s.symbol, outcome: s.outcome, won: s.won, void: s.result === "void", at: s.settled_at })),
  )
  const sales = closed.filter((t) => t.how === "sale" && inDay(t.closed_at))
  const symbols = [...new Set([...sales.map((t) => t.symbol), ...daySettlements.map((s) => s.symbol)])]
  // Who bought what was sold: the entry's decider (the plan is gone once a position is sold).
  const buyers = new Map((await col.orders.find({ symbol: { $in: symbols }, side: "buy", filled_qty: { $gt: 0 } }, { projection: { symbol: 1, decider: 1 } }).sort({ created_at: 1 }).toArray()).map((o) => [o.symbol, o.decider]))
  const stored = new Map((await col.markets.find({ _id: { $in: symbols } }, { projection: { _id: 1, category: 1, title: 1 } }).toArray()).map((m) => [m._id, m]))
  const marketOf = (symbol: string) => ctx.markets.get(symbol) ?? stored.get(symbol)
  const byCategory: Partial<Record<Category, Tally>> = {}
  const byBook: Partial<Record<Book, Tally>> = {}
  const perMarket = new Map<string, { title: string; pnl: number }>()
  const tally = (symbol: string, title: string, pnl: number) => {
    const p = perMarket.get(symbol) ?? { title, pnl: 0 }
    p.pnl = round2(p.pnl + pnl)
    perMarket.set(symbol, p)
  }
  for (const t of sales) {
    const m = marketOf(t.symbol)
    add(byCategory, m?.category ?? "other", t.pnl_usd, false, false)
    add(byBook, buyers.get(t.symbol) === "agent" ? "agent" : "core", t.pnl_usd, false, false)
    tally(t.symbol, m?.title ?? t.symbol, t.pnl_usd)
  }
  for (const s of daySettlements) {
    add(byCategory, s.category, s.pnl_usd, true, s.won)
    add(byBook, s.book, s.pnl_usd, true, s.won)
    tally(s.symbol, s.title, s.pnl_usd)
  }
  const ranked = [...perMarket.entries()].sort((a, b) => a[1].pnl - b[1].pnl)
  const realized = round2(sales.reduce((s, t) => s + t.pnl_usd, 0) + daySettlements.reduce((s, x) => s + x.pnl_usd, 0))
  const starting = settings.current.account.starting_capital
  const pnl = round2(equity.end - equity.start)
  const doc: DailyStatsDoc = {
    _id: day,
    trading_day: day,
    start_equity: round2(equity.start),
    end_equity: round2(equity.end),
    pnl,
    pnl_pct: equity.start > 0 ? round2((pnl / equity.start) * 100) : 0,
    total_return_pct: starting > 0 ? round2(((equity.end - starting) / starting) * 100) : 0,
    orders_filled: today.length,
    buys: today.filter((f) => f.side === "buy").length,
    sells: today.filter((f) => f.side === "sell").length,
    realized_pnl: realized,
    settled: daySettlements.length,
    won: daySettlements.filter((s) => s.won).length,
    lost: daySettlements.filter((s) => !s.won && s.result !== "void").length,
    fees: round2(today.reduce((s, f) => s + f.qty * FEE_PER_CONTRACT, 0)),
    by_category: byCategory,
    by_book: byBook,
    best: ranked.length && ranked.at(-1)![1].pnl > 0 ? { symbol: ranked.at(-1)![0], title: ranked.at(-1)![1].title, pnl: ranked.at(-1)![1].pnl } : null,
    worst: ranked.length && ranked[0]![1].pnl < 0 ? { symbol: ranked[0]![0], title: ranked[0]![1].title, pnl: ranked[0]![1].pnl } : null,
    updated_at: nowOf(ctx),
  }
  await col.dailyStats.replaceOne({ _id: day }, doc, { upsert: true })
  bus.emit(
    "daily.stats",
    { day, pnl, pnl_pct: doc.pnl_pct, settled: doc.settled, won: doc.won },
    { summary: `Day closed ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)} (${doc.pnl_pct}%): ${doc.settled} settled, ${doc.won} won` },
  )
  return doc
}
