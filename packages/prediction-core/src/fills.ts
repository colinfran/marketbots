import type { EventOutcome } from "./alpaca"
import { FEE_PER_CONTRACT, round2 } from "./markets"

/**
 * Realized P&L, first in first out per market and side: a sale closes the oldest contracts first,
 * and a settlement closes whatever is left at $1 (the side won) or $0. The fee is counted on every
 * contract bought and sold (never on a settlement), whatever paper charges.
 */

export type Fill = { symbol: string; outcome: EventOutcome; side: "buy" | "sell"; qty: number; price: number; at: Date; order_id: string }

export type SettlementFill = { symbol: string; outcome: EventOutcome; won: boolean; void?: boolean; at: Date }

export type ClosedTrade = {
  symbol: string
  outcome: EventOutcome
  qty: number
  entry_price: number
  exit_price: number
  pnl_usd: number
  return_pct: number
  opened_at: Date
  closed_at: Date
  how: "sale" | "settlement"
}

/** The client order id prefix of every order this bot sends (`pmb-<kind>-…`). */
export const ORDER_PREFIX = "pmb-"

export const realizedTrades = (fills: Fill[], settlements: SettlementFill[] = [], fee = FEE_PER_CONTRACT): { closed: ClosedTrade[]; open: Map<string, { qty: number; cost: number }> } => {
  type Lot = { qty: number; price: number; at: Date }
  const lots = new Map<string, Lot[]>()
  const closed: ClosedTrade[] = []
  const events = [
    ...fills.map((f) => ({ at: f.at, kind: "fill" as const, f })),
    ...settlements.map((s) => ({ at: s.at, kind: "settle" as const, s })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime() || (a.kind === "fill" ? -1 : 1))

  const close = (key: string, symbol: string, outcome: EventOutcome, qty: number, exit: number, at: Date, how: ClosedTrade["how"]) => {
    const book = lots.get(key) ?? []
    let left = qty
    while (left > 0 && book.length) {
      const lot = book[0]!
      const take = Math.min(lot.qty, left)
      const exitFee = how === "sale" ? fee : 0
      const pnl = take * (exit - exitFee - (lot.price + fee))
      closed.push({
        symbol,
        outcome,
        qty: take,
        entry_price: lot.price,
        exit_price: exit,
        pnl_usd: round2(pnl),
        return_pct: round2((pnl / (take * (lot.price + fee))) * 100),
        opened_at: lot.at,
        closed_at: at,
        how,
      })
      lot.qty -= take
      left -= take
      if (lot.qty <= 0) book.shift()
    }
    lots.set(key, book)
  }

  for (const e of events) {
    if (e.kind === "fill") {
      const key = `${e.f.symbol}:${e.f.outcome}`
      if (e.f.side === "buy") lots.set(key, [...(lots.get(key) ?? []), { qty: e.f.qty, price: e.f.price, at: e.f.at }])
      else close(key, e.f.symbol, e.f.outcome, e.f.qty, e.f.price, e.f.at, "sale")
    } else {
      const key = `${e.s.symbol}:${e.s.outcome}`
      const qty = (lots.get(key) ?? []).reduce((s, l) => s + l.qty, 0)
      if (qty > 0) {
        const value = e.s.void ? (lots.get(key)?.[0]?.price ?? 0) : e.s.won ? 1 : 0
        close(key, e.s.symbol, e.s.outcome, qty, value, e.s.at, "settlement")
      }
    }
  }
  const open = new Map<string, { qty: number; cost: number }>()
  for (const [key, book] of lots) {
    const qty = book.reduce((s, l) => s + l.qty, 0)
    if (qty > 0) open.set(key, { qty, cost: round2(book.reduce((s, l) => s + l.qty * (l.price + fee), 0)) })
  }
  return { closed, open }
}
