import type { ChartBars, ChartPoint } from "@mb/prediction-core/db"
import { type KalshiCandle, kNum } from "@mb/prediction-core/kalshi"
import { round4 } from "@mb/prediction-core/markets"
import type { Kalshi } from "../kalshi/client"

/**
 * A market's price chart from Kalshi's candles: the Yes midpoint (the market's probability) over
 * the last day (1-minute candles), the last week (hourly) and since it opened (daily). Also the
 * candles as 1-minute bars for the history store's backfill (../history/backfill.ts).
 */

const DAY_S = 86_400
const MIN_MS = 60_000

const inside = (p: number | null): p is number => p !== null && p > 0 && p < 1

/** The midpoint of two prices when both are inside (0, 1), else null. */
const mid = (bid: number | null, ask: number | null) => (inside(bid) && inside(ask) && ask >= bid ? (bid + ask) / 2 : null)

/** A candle's Yes midpoint at its close, else its last trade or mean price. */
export const candlePrice = (c: KalshiCandle): number | null => {
  const m = mid(kNum(c.yes_bid?.close_dollars), kNum(c.yes_ask?.close_dollars))
  if (m !== null) return round4(m)
  const close = kNum(c.price?.close_dollars) ?? kNum(c.price?.mean_dollars)
  return inside(close) ? round4(close) : null
}

export const candlePoint = (c: KalshiCandle): ChartPoint | null => {
  const p = candlePrice(c)
  if (p === null) return null
  const v = kNum(c.volume_fp)
  return v !== null ? { t: c.end_period_ts * 1000, p, v } : { t: c.end_period_ts * 1000, p }
}

const points = (candles: KalshiCandle[]) => candles.flatMap((c) => candlePoint(c) ?? [])

export type ChartMarket = { ticker: string; series: string; open_time: Date | null }

/** The three ranges of a market's chart (three candle requests). */
export const chartBars = async (kalshi: Pick<Kalshi, "candles">, m: ChartMarket, now = new Date()): Promise<ChartBars> => {
  const end = Math.floor(now.getTime() / 1000)
  const opened = m.open_time ? Math.floor(m.open_time.getTime() / 1000) : end - 90 * DAY_S
  const [day, week, all] = await Promise.all([
    kalshi.candles(m.series, m.ticker, Math.max(opened, end - DAY_S), end, 1),
    kalshi.candles(m.series, m.ticker, Math.max(opened, end - 7 * DAY_S), end, 60),
    kalshi.candles(m.series, m.ticker, Math.max(opened, end - 730 * DAY_S), end, 1440),
  ])
  return { ranges: { "1D": points(day), "1W": points(week), ALL: points(all) }, as_of: now.toISOString() }
}

/** 1-minute candles as the history store's bars (open/high/low/close of the Yes midpoint; Kalshi's candles end at `end_period_ts`). */
export const candleBars = (ticker: string, candles: KalshiCandle[]) =>
  candles.flatMap((c) => {
    const close = candlePrice(c)
    if (close === null) return []
    const at = (side: "open_dollars" | "high_dollars" | "low_dollars") => {
      const b = kNum((c.yes_bid as Record<string, string | undefined> | undefined)?.[side])
      const a = kNum((c.yes_ask as Record<string, string | undefined> | undefined)?.[side])
      return mid(b, a)
    }
    const open = at("open_dollars") ?? close
    const high = Math.max(at("high_dollars") ?? close, open, close)
    const low = Math.min(at("low_dollars") ?? close, open, close)
    return [{ symbol: ticker, t: c.end_period_ts * 1000 - MIN_MS, open: round4(open), high: round4(high), low: round4(low), close, volume: kNum(c.volume_fp) ?? 0, source: "kalshi" }]
  })
