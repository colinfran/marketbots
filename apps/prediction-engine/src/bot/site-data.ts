import type { AlpacaAccount, AlpacaPosition } from "@mb/prediction-core/alpaca"
import { type AccountSnapshot, type ChartBars, type HeldPosition, type HistoryRangeKey, planId, type PositionPlanDoc } from "@mb/prediction-core/db"
import { FEE_PER_CONTRACT, type MarketDoc, markOf, type Quote, round2, round4 } from "@mb/prediction-core/markets"
import type { CalibrationTable } from "@mb/prediction-core/models"
import { chartBars } from "../market/charts"
import { nowOf, type TradingContext } from "./context"
import { positionOutcome } from "./risk"

/**
 * The dashboard never calls Alpaca or Kalshi (it holds no keys), so the engine copies what the
 * website shows into MongoDB's `cache` collection (keys and shapes in @mb/prediction-core/db):
 *
 *   alpaca:account          the account, its event-contract positions and `held` (each joined with
 *                           its market, its plan and the latest quote)
 *   alpaca:history:<range>  Alpaca's equity history per range (1D, 1W, 1M, 1A)
 *   chart:<ticker>          the Yes midpoint over a day, a week and the market's life (Kalshi's
 *                           candles), for held and recently traded markets
 *   calibration             the nightly calibration table (./calibration.ts)
 */

const DAY_MS = 86_400_000

export const ACCOUNT_KEY = "alpaca:account"
export const CALIBRATION_KEY = "calibration"
export const historyKey = (range: HistoryRangeKey) => `alpaca:history:${range}`
export const chartKey = (ticker: string) => `chart:${ticker}`

export const putCache = (col: TradingContext["col"], key: string, data: unknown, keepMs = 7 * DAY_MS, now = new Date()) =>
  col.cache.updateOne({ _id: key }, { $set: { data, fetched_at: now, expires_at: new Date(now.getTime() + keepMs) } }, { upsert: true })

/** Held positions as the dashboard shows them: Alpaca's numbers, the market's terms, the plan and the mark (the bid, else the midpoint). */
export const heldPositions = (
  positions: AlpacaPosition[],
  plans: PositionPlanDoc[],
  market: (symbol: string) => MarketDoc | null | undefined,
  quote: (symbol: string) => Pick<Quote, "yes_bid" | "yes_ask" | "last"> | null,
): HeldPosition[] =>
  positions.flatMap((p) => {
    const outcome = positionOutcome(p, (symbol) => plans.find((x) => x.symbol === symbol)?.outcome ?? null)
    if (!outcome) return []
    const plan = plans.find((x) => x._id === planId(p.symbol, outcome)) ?? null
    const m = market(p.symbol) ?? null
    const qty = Number(p.qty)
    const avg = Number(p.avg_entry_price)
    const q = quote(p.symbol) ?? (m ? { yes_bid: m.yes_bid, yes_ask: m.yes_ask, last: m.last } : null)
    const mark = q ? markOf(q, outcome) : p.current_price ? Number(p.current_price) : null
    // Cost is the price paid; the unrealized P&L counts the fee on both sides (bought, and to sell at the mark).
    const cost = round2(qty * avg)
    const value = mark !== null ? round2(qty * mark) : null
    return [
      {
        symbol: p.symbol,
        outcome,
        qty,
        avg_price: round4(avg),
        cost_usd: cost,
        mark: mark !== null ? round4(mark) : null,
        value_usd: value,
        unrealized_usd: value !== null ? round2(value - cost - 2 * qty * FEE_PER_CONTRACT) : null,
        payout_usd: round2(qty),
        title: m?.title ?? plan?.title ?? p.symbol,
        event_ticker: m?.event_ticker ?? plan?.event_ticker ?? p.symbol,
        category: m?.category ?? plan?.category ?? "other",
        close_time: (m?.close_time ?? plan?.close_time)?.toISOString() ?? null,
        book: plan?.book ?? null,
        probability: plan?.probability ?? null,
        thesis: plan?.thesis ?? null,
      },
    ]
  })

/** Writes the account snapshot (the account and positions just read from Alpaca). */
export const writeAccountSnapshot = async (
  ctx: Pick<TradingContext, "col" | "markets" | "quotes" | "now">,
  account: AlpacaAccount,
  positions: AlpacaPosition[],
): Promise<AccountSnapshot> => {
  const now = nowOf(ctx)
  const plans = await ctx.col.plans.find().toArray()
  const missing = positions.filter((p) => !ctx.markets.get(p.symbol)).map((p) => p.symbol)
  const stored = new Map(missing.length ? (await ctx.col.markets.find({ _id: { $in: missing } }).toArray()).map((m) => [m._id, m]) : [])
  const held = heldPositions(positions, plans, (s) => ctx.markets.get(s) ?? stored.get(s), (s) => ctx.quotes.quote(s, 5 * 60_000))
  const snapshot: AccountSnapshot = { account, positions, held, as_of: now.toISOString() }
  await putCache(ctx.col, ACCOUNT_KEY, snapshot, 7 * DAY_MS, now)
  return snapshot
}

export const HISTORY_RANGES: { key: HistoryRangeKey; period: string; timeframe: string }[] = [
  { key: "1D", period: "1D", timeframe: "5Min" },
  { key: "1W", period: "1W", timeframe: "1H" },
  { key: "1M", period: "1M", timeframe: "1D" },
  { key: "1A", period: "1A", timeframe: "1D" },
]

export const refreshHistory = async (ctx: Pick<TradingContext, "col" | "alpaca" | "now">, keys: HistoryRangeKey[]) => {
  if (!ctx.alpaca) return
  for (const range of HISTORY_RANGES.filter((r) => keys.includes(r.key))) {
    const history = await ctx.alpaca.getPortfolioHistory(range.period, range.timeframe)
    await putCache(ctx.col, historyKey(range.key), history, 7 * DAY_MS, nowOf(ctx))
  }
}

/** Markets with a page worth a chart: what's held, then what was traded or decided on in the last 30 days. */
export const chartTickers = async (ctx: Pick<TradingContext, "col" | "now">, held: string[], limit = 60): Promise<string[]> => {
  const since = new Date(nowOf(ctx).getTime() - 30 * DAY_MS)
  const [traded, decided] = await Promise.all([
    ctx.col.orders.distinct("symbol", { filled_qty: { $gt: 0 }, created_at: { $gte: since } }),
    ctx.col.decisions.distinct("symbol", { created_at: { $gte: since }, status: { $in: ["executed", "rejected"] } }),
  ])
  return [...new Set([...held, ...traded, ...decided])].slice(0, limit)
}

/** Each market's chart from Kalshi's candles (three requests a market). A market Kalshi no longer knows is skipped. */
export const refreshCharts = async (ctx: Pick<TradingContext, "col" | "kalshi" | "markets" | "log" | "now">, tickers: string[]): Promise<number> => {
  let written = 0
  const now = nowOf(ctx)
  for (const ticker of tickers) {
    const m = ctx.markets.get(ticker) ?? (await ctx.col.markets.findOne({ _id: ticker }, { projection: { series_ticker: 1, open_time: 1 } }))
    const series = m?.series_ticker ?? ticker.split("-")[0]!
    try {
      const data: ChartBars = await chartBars(ctx.kalshi, { ticker, series, open_time: m?.open_time ?? null }, now)
      await putCache(ctx.col, chartKey(ticker), data, 30 * DAY_MS, now)
      written += 1
    } catch (error) {
      ctx.log.debug("chart refresh failed", { ticker, error: (error as Error).message })
    }
  }
  return written
}

export const writeCalibration = (col: TradingContext["col"], table: CalibrationTable, now = new Date()) => putCache(col, CALIBRATION_KEY, table, 14 * DAY_MS, now)
