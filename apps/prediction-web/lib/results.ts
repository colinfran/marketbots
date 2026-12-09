import type { EventOutcome } from "@mb/prediction-core/alpaca"
import type { Book, DailyStatsDoc, ForecastDoc, OrderRole, SettlementDoc } from "@mb/prediction-core/db"
import type { Decider } from "@mb/prediction-core/events"
import { realizedTrades } from "@mb/prediction-core/fills"
import { FEE_PER_CONTRACT, type Category, type ModelName, round2 } from "@mb/prediction-core/markets"
import { brierSkill } from "@mb/prediction-core/models"

/**
 * The bot's results, computed from its books: closed positions (sales by first-in first-out lots,
 * settlements as the engine booked them), P&L grouped every way Analytics shows it, and the
 * forecast ledger's scores. Pure functions: lib/queries.ts reads the documents, these add them up.
 */

/** One filled order (or the filled part of one). */
export type FillInput = {
  id: string
  symbol: string
  outcome: EventOutcome
  side: "buy" | "sell"
  qty: number
  price: number
  at: Date
  role: OrderRole
  decider: Decider | null
  decision_id: string | null
}

/** A fill with the P&L it realized (sales only). */
export type FillRow = FillInput & { realized_pnl: number | null }

/** A position closed by a sale or by its market's settlement. */
export type ClosedRow = {
  id: string
  symbol: string
  outcome: EventOutcome
  how: "sale" | "settlement"
  qty: number
  /** Average price paid per contract, before fees. */
  entry_price: number | null
  /** The sale's price, or what a contract paid at settlement ($1 or $0). */
  exit_price: number
  pnl_usd: number
  return_pct: number | null
  closed_at: Date
  book: Book | null
  model: ModelName | null
  category: Category | null
  /** Settlements: the market's result and whether the side held won. */
  result: "yes" | "no" | "void" | null
  won: boolean | null
}

const bookOf = (decider: Decider | null | undefined): Book | null => (decider === "core" || decider === "agent" ? decider : null)

/**
 * Closed positions and each fill's realized P&L. Sales are matched against the oldest contracts
 * bought first (@mb/prediction-core/fills realizedTrades, fees counted); a settlement's P&L is the
 * engine's own booking (`settlements`), which closes whatever was left at $1 or $0.
 */
export const closeBooks = (
  fills: FillInput[],
  settlements: SettlementDoc[],
  { category = () => null, model = () => null }: { category?: (symbol: string) => Category | null; model?: (decisionId: string) => ModelName | null } = {},
): { fills: FillRow[]; closed: ClosedRow[] } => {
  const sorted = [...fills].sort((a, b) => a.at.getTime() - b.at.getTime())
  const { closed: lots } = realizedTrades(
    sorted.map((f) => ({ symbol: f.symbol, outcome: f.outcome, side: f.side, qty: f.qty, price: f.price, at: f.at, order_id: f.id })),
    settlements.map((s) => ({ symbol: s.symbol, outcome: s.outcome, won: s.won, void: s.result === "void", at: s.settled_at })),
  )

  // The lots each sale closed, by market, side and time.
  const key = (symbol: string, outcome: string, at: Date) => `${symbol}:${outcome}:${at.getTime()}`
  const sales = new Map<string, { qty: number; cost: number; pnl: number }>()
  for (const lot of lots) {
    if (lot.how !== "sale") continue
    const k = key(lot.symbol, lot.outcome, lot.closed_at)
    const s = sales.get(k) ?? { qty: 0, cost: 0, pnl: 0 }
    s.qty += lot.qty
    s.cost += lot.qty * lot.entry_price
    s.pnl += lot.pnl_usd
    sales.set(k, s)
  }

  const lastBuy = new Map<string, FillInput>()
  const rows: FillRow[] = []
  const closed: ClosedRow[] = []
  for (const f of sorted) {
    const side = `${f.symbol}:${f.outcome}`
    if (f.side === "buy") {
      lastBuy.set(side, f)
      rows.push({ ...f, realized_pnl: null })
      continue
    }
    const k = key(f.symbol, f.outcome, f.at)
    const sale = sales.get(k)
    // Two sales of one side at the same instant share one entry: the first fill carries it.
    sales.delete(k)
    rows.push({ ...f, realized_pnl: sale ? round2(sale.pnl) : null })
    if (!sale) continue
    const entry = lastBuy.get(side)
    closed.push({
      id: f.id,
      symbol: f.symbol,
      outcome: f.outcome,
      how: "sale",
      qty: sale.qty,
      entry_price: sale.qty ? sale.cost / sale.qty : null,
      exit_price: f.price,
      pnl_usd: round2(sale.pnl),
      return_pct: sale.cost > 0 ? round2((sale.pnl / (sale.cost + sale.qty * FEE_PER_CONTRACT)) * 100) : null,
      closed_at: f.at,
      book: bookOf(entry?.decider),
      model: entry?.decision_id ? model(entry.decision_id) : null,
      category: category(f.symbol),
      result: null,
      won: null,
    })
  }

  for (const s of settlements) {
    const entry = s.qty ? s.cost_usd / s.qty : null
    const paid = s.cost_usd + s.fees_usd
    closed.push({
      id: s._id,
      symbol: s.symbol,
      outcome: s.outcome,
      how: "settlement",
      qty: s.qty,
      entry_price: entry,
      exit_price: s.result === "void" ? (entry ?? 0) : s.won ? 1 : 0,
      pnl_usd: s.pnl_usd,
      return_pct: paid > 0 ? round2((s.pnl_usd / paid) * 100) : null,
      closed_at: s.settled_at,
      book: s.book,
      model: s.model,
      category: s.category,
      result: s.result,
      won: s.result === "void" ? null : s.won,
    })
  }
  closed.sort((a, b) => b.closed_at.getTime() - a.closed_at.getTime())
  return { fills: rows, closed }
}

export type PnlGroup = { key: string; n: number; wins: number; losses: number; pnl: number; contracts: number }

/** Closed positions added up by a key (category, book, model…); the biggest winners first. Rows without a key are left out. */
export const groupPnl = (closed: ClosedRow[], keyOf: (c: ClosedRow) => string | null): PnlGroup[] => {
  const groups = new Map<string, PnlGroup>()
  for (const c of closed) {
    const key = keyOf(c)
    if (key === null) continue
    const g = groups.get(key) ?? { key, n: 0, wins: 0, losses: 0, pnl: 0, contracts: 0 }
    g.n += 1
    g.contracts += c.qty
    g.pnl = round2(g.pnl + c.pnl_usd)
    if (c.pnl_usd > 0) g.wins += 1
    if (c.pnl_usd < 0) g.losses += 1
    groups.set(key, g)
  }
  return [...groups.values()].sort((a, b) => b.pnl - a.pnl)
}

export type PriceBucket = { bucket: number; label: string; n: number; wins: number; pnl: number; perContract: number }

/** Closed positions by the price paid for the side held, in ten-cent buckets: does buying longshots or favorites pay? */
export const priceBuckets = (closed: ClosedRow[]): PriceBucket[] => {
  const out: PriceBucket[] = []
  for (let b = 0; b < 10; b++) {
    const rows = closed.filter((c) => c.entry_price !== null && Math.min(9, Math.max(0, Math.floor(c.entry_price * 10 + 1e-9))) === b)
    if (!rows.length) continue
    const pnl = round2(rows.reduce((s, c) => s + c.pnl_usd, 0))
    const qty = rows.reduce((s, c) => s + c.qty, 0)
    out.push({ bucket: b, label: `${b * 10}–${b * 10 + 10}¢`, n: rows.length, wins: rows.filter((c) => c.pnl_usd > 0).length, pnl, perContract: qty ? pnl / qty : 0 })
  }
  return out
}

/** A running total of realized P&L from $0, one point per closed position, oldest first (the shared cumulative chart's input). */
export const cumulativePnl = <C extends ClosedRow>(closed: C[], label: (c: C) => string = (c) => c.symbol) => {
  const rows = [...closed].sort((a, b) => a.closed_at.getTime() - b.closed_at.getTime())
  if (!rows.length) return []
  let cum = 0
  return [
    { t: rows[0].closed_at.getTime(), symbol: "", pnl: 0, cum: 0 },
    ...rows.map((c) => {
      cum += c.pnl_usd
      return { t: c.closed_at.getTime(), symbol: label(c), pnl: c.pnl_usd, cum: round2(cum) }
    }),
  ]
}

/** The deepest fall of daily closing equity below its running peak, in % (the starting balance is the first peak). */
export const maxDrawdownPct = (stats: Pick<DailyStatsDoc, "trading_day" | "end_equity">[], start: number) => {
  let peak = start
  let worst = 0
  for (const s of [...stats].sort((a, b) => a.trading_day.localeCompare(b.trading_day))) {
    peak = Math.max(peak, s.end_equity)
    if (peak > 0) worst = Math.min(worst, (s.end_equity / peak - 1) * 100)
  }
  return worst
}

// ─── The forecast ledger ────────────────────────────────────────────────────

type Scored = Pick<ForecastDoc, "source" | "p_yes" | "market_p_yes" | "result" | "brier" | "market_brier" | "resolved_at"> & Partial<Pick<ForecastDoc, "category">>

/** A forecast that resolved Yes or No and has both Brier scores (voided markets don't count). */
export const isScored = (f: Scored): f is Scored & { result: "yes" | "no"; brier: number; market_brier: number } =>
  (f.result === "yes" || f.result === "no") && typeof f.brier === "number" && typeof f.market_brier === "number"

export type LedgerRow = {
  source: string
  /** The category every forecast of the row is on, if they share one. */
  category: Category | null
  /** A row of a model that forecasts several categories: one row per category, as its skill gate judges them. */
  split: boolean
  n: number
  /** Mean Brier score of the bot's probabilities, and of the market's prices it traded against. */
  brier: number
  marketBrier: number
  /** 1 − Σ bot / Σ market: above 0, the bot's probabilities beat the prices. */
  skill: number | null
  /** The same over the newest `window` forecasts (the core's skill gate). */
  recentN: number
  recentSkill: number | null
}

const score = (source: string, rows: (Scored & { brier: number; market_brier: number })[], window: number, split = false): LedgerRow => {
  const recent = [...rows].sort((a, b) => (b.resolved_at?.getTime() ?? 0) - (a.resolved_at?.getTime() ?? 0)).slice(0, window)
  const pairs = (xs: typeof rows) => xs.map((f) => ({ bot: f.brier, market: f.market_brier }))
  const categories = new Set(rows.map((f) => f.category ?? null))
  return {
    source,
    category: categories.size === 1 ? [...categories][0]! : null,
    split,
    n: rows.length,
    brier: rows.reduce((s, f) => s + f.brier, 0) / rows.length,
    marketBrier: rows.reduce((s, f) => s + f.market_brier, 0) / rows.length,
    skill: brierSkill(pairs(rows)),
    recentN: recent.length,
    recentSkill: brierSkill(pairs(recent)),
  }
}

/**
 * Brier scores of the bot against the market, per source (each model, the agent), most forecasts
 * first, then all sources together. A model that forecasts several categories gets a row per
 * category, as the core's skill gate judges it (the volatility model's crypto and index markets).
 */
export const scoreSources = (forecasts: Scored[], window: number): { rows: LedgerRow[]; all: LedgerRow | null } => {
  const scored = forecasts.filter(isScored)
  const bySource = new Map<string, typeof scored>()
  for (const f of scored) bySource.set(f.source, [...(bySource.get(f.source) ?? []), f])
  const rows = [...bySource]
    .flatMap(([source, xs]) => {
      const byCategory = new Map<Category | null, typeof scored>()
      for (const f of xs) byCategory.set(f.category ?? null, [...(byCategory.get(f.category ?? null) ?? []), f])
      if (source === "agent" || byCategory.size < 2) return [score(source, xs, window)]
      return [...byCategory.values()].map((ys) => score(source, ys, window, true))
    })
    .sort((a, b) => b.n - a.n)
  return { rows, all: scored.length ? score("all", scored, window) : null }
}

export type CalibrationPoint = {
  bucket: number
  /** The bucket's range of stated probabilities, e.g. 0.4–0.5. */
  lo: number
  hi: number
  n: number
  /** Mean stated probability of Yes, and the share that resolved Yes. */
  meanP: number
  yesRate: number
}

const buckets = (rows: { p: number; yes: boolean }[]): CalibrationPoint[] => {
  const out: CalibrationPoint[] = []
  for (let b = 0; b < 10; b++) {
    const xs = rows.filter((r) => Math.min(9, Math.max(0, Math.floor(r.p * 10))) === b)
    if (!xs.length) continue
    out.push({ bucket: b, lo: b / 10, hi: (b + 1) / 10, n: xs.length, meanP: xs.reduce((s, r) => s + r.p, 0) / xs.length, yesRate: xs.filter((r) => r.yes).length / xs.length })
  }
  return out
}

/** The calibration curve: the bot's probabilities of Yes in ten buckets against how often Yes happened, and the market's prices the same way. */
export const calibration = (forecasts: Scored[]): { bot: CalibrationPoint[]; market: CalibrationPoint[]; n: number } => {
  const scored = forecasts.filter(isScored)
  return {
    n: scored.length,
    bot: buckets(scored.map((f) => ({ p: f.p_yes, yes: f.result === "yes" }))),
    market: buckets(scored.flatMap((f) => (f.market_p_yes === null ? [] : [{ p: f.market_p_yes, yes: f.result === "yes" }]))),
  }
}
