import { errorMessage, type Logger } from "@mb/engine-kit/log"
import { sleep } from "@mb/engine-kit/util/async"
import { kNum, type KalshiCandle } from "@mb/prediction-core/kalshi"
import { FEE_PER_CONTRACT } from "@mb/prediction-core/markets"
import { CALIBRATION_HORIZONS_H, type CalibrationCell, type CalibrationTable } from "@mb/prediction-core/models"
import type { Kalshi } from "../kalshi/client"

/**
 * The calibration table (docs/plans/PREDICTION.md §3.4), rebuilt nightly from Kalshi's settled
 * markets: for each settled binary market of a fixed list of busy series (the 2026-12-02 study's),
 * the Yes bid and ask in the hourly candle that many hours before the close, then per category
 * and price bucket of ten cents: how often Yes won, and what buying either side at the touch and
 * holding to settlement made after the fee. A prior for the agent and a check on the models, not
 * a trading model.
 *
 * Small and paced: at most `maxPerSeries` markets per series from the last `days` days, one candle
 * request per market, with a pause between requests on top of the client's own pacing, so the
 * universe and the watch set's quotes never wait long behind it.
 */

/** The study's series, by the bot's category. */
export const CALIBRATION_SERIES: Record<string, string[]> = {
  sports: ["KXNFLGAME", "KXNFLSPREAD", "KXNFLTOTAL", "KXNBAGAME", "KXNHLGAME", "KXNCAAFGAME", "KXNCAAMBGAME", "KXEPLGAME", "KXUFCFIGHT", "KXCS2GAME", "KXITFMATCH", "KXATPCHALLENGERMATCH", "KXLALIGAGAME", "KXNFLTD"],
  weather: ["KXHIGHNY", "KXHIGHCHI", "KXHIGHLAX", "KXHIGHMIA", "KXHIGHDEN", "KXHIGHAUS", "KXHIGHPHIL", "KXRAIN"],
  crypto: ["KXBTCD", "KXETHD"],
  financials: ["KXINXU", "KXNASDAQ100U"],
  economics: ["KXAAAGASW", "KXCPI", "KXFED", "KXJOBLESS"],
  entertainment: ["KXRT", "KXSPOTIFYD", "KXNETFLIXRANKMOVIE"],
  politics: ["KXTRUMPSAY", "KXHORMUZWEEKLY", "KXAPPROVAL"],
}

/** One settled market: its result and the touch at each horizon before its close. */
export type CalibrationRow = { category: string; series: string; ticker: string; result: "yes" | "no"; close: number; touch: Record<string, { ask: number; bid: number }> }

/** A candle's Yes ask and bid at its close, when the book was two-sided and at most 6¢ wide. */
export const candleTouch = (c: KalshiCandle | undefined): { ask: number; bid: number } | null => {
  if (!c) return null
  const bid = kNum(c.yes_bid?.close_dollars)
  const ask = kNum(c.yes_ask?.close_dollars)
  if (bid === null || ask === null || ask <= 0 || bid < 0 || ask > 1 || ask - bid > 0.06 + 1e-9) return null
  return { ask, bid }
}

/** The touch at each horizon: the candle ending nearest to (and within 30 minutes of) that many hours before the close. */
export const touchesBeforeClose = (candles: KalshiCandle[], closeTs: number): CalibrationRow["touch"] => {
  const out: CalibrationRow["touch"] = {}
  for (const h of CALIBRATION_HORIZONS_H) {
    const target = closeTs - h * 3_600
    let best: KalshiCandle | undefined
    for (const c of candles) if (Math.abs(c.end_period_ts - target) <= 1_800 && (!best || Math.abs(c.end_period_ts - target) < Math.abs(best.end_period_ts - target))) best = c
    const t = candleTouch(best)
    if (t) out[String(h)] = t
  }
  return out
}

export type CalibrationOptions = { now?: Date; days?: number; maxPerSeries?: number; pauseMs?: number; signal?: AbortSignal; log?: Logger; series?: Record<string, string[]> }

/** The settled markets and their touches (one request per series, one per market). */
export const calibrationRows = async (kalshi: Pick<Kalshi, "settledMarkets" | "candles">, o: CalibrationOptions = {}): Promise<CalibrationRow[]> => {
  const now = Math.floor((o.now ?? new Date()).getTime() / 1000)
  const since = now - (o.days ?? 40) * 86_400
  const rows: CalibrationRow[] = []
  for (const [category, list] of Object.entries(o.series ?? CALIBRATION_SERIES)) {
    for (const series of list) {
      if (o.signal?.aborted) return rows
      let markets
      try {
        markets = (await kalshi.settledMarkets(series, since)).filter((m) => (m.market_type ?? "binary") === "binary" && (m.result === "yes" || m.result === "no")).slice(0, o.maxPerSeries ?? 40)
      } catch (error) {
        o.log?.debug("calibration: settled markets failed", { series, error: errorMessage(error) })
        continue
      }
      for (const m of markets) {
        if (o.signal?.aborted) return rows
        const close = Math.floor(Date.parse(m.close_time) / 1000)
        if (!Number.isFinite(close)) continue
        try {
          const candles = await kalshi.candles(series, m.ticker, close - 50 * 3_600, close, 60)
          rows.push({ category, series, ticker: m.ticker, result: m.result as "yes" | "no", close, touch: touchesBeforeClose(candles, close) })
        } catch (error) {
          o.log?.debug("calibration: candles failed", { ticker: m.ticker, error: errorMessage(error) })
        }
        if (o.pauseMs) await sleep(o.pauseMs, o.signal)
      }
    }
  }
  return rows
}

const r4 = (n: number) => Math.round(n * 10_000) / 10_000

/** Rows into the table: per category and "all", per horizon, ten price buckets (null where no market fell). */
export const calibrationTable = (rows: CalibrationRow[], builtAt = new Date(), fee = FEE_PER_CONTRACT): CalibrationTable => {
  type Acc = { n: number; yes: number; evYes: number; evNo: number }
  const acc = new Map<string, Acc[]>()
  const bucketsOf = (key: string) => {
    let b = acc.get(key)
    if (!b) acc.set(key, (b = Array.from({ length: 10 }, () => ({ n: 0, yes: 0, evYes: 0, evNo: 0 }))))
    return b
  }
  for (const row of rows) {
    const y = row.result === "yes" ? 1 : 0
    for (const [h, t] of Object.entries(row.touch)) {
      const mid = (t.ask + t.bid) / 2
      const k = Math.min(9, Math.max(0, Math.floor(mid * 10)))
      for (const category of [row.category, "all"]) {
        const cell = bucketsOf(`${category}|${h}`)[k]!
        cell.n += 1
        cell.yes += y
        cell.evYes += y - t.ask - fee
        cell.evNo += 1 - y - (1 - t.bid) - fee
      }
    }
  }
  const cells: CalibrationTable["cells"] = {}
  for (const [key, buckets] of acc) {
    const [category, h] = key.split("|") as [string, string]
    ;(cells[category] ??= {})[h] = buckets.map((b): CalibrationCell | null => (b.n ? { n: b.n, yes_rate: r4(b.yes / b.n), ev_buy_yes: r4(b.evYes / b.n), ev_buy_no: r4(b.evNo / b.n) } : null))
  }
  return { built_at: builtAt.toISOString(), markets: rows.length, cells }
}

export const buildCalibration = async (kalshi: Pick<Kalshi, "settledMarkets" | "candles">, o: CalibrationOptions = {}): Promise<CalibrationTable> =>
  calibrationTable(await calibrationRows(kalshi, o), o.now ?? new Date())
