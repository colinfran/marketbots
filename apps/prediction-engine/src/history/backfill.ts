import { sleep } from "@mb/engine-kit/util/async"
import { upsertBars } from "@mb/history/bars"
import { loadJob, saveJob, type HistoryJob } from "@mb/history/jobs"
import type { Kalshi } from "../kalshi/client"
import { candleBars } from "../market/charts"

/**
 * The prediction bot's backfill for the history store (docs/plans/PREDICTION.md §4.2): Kalshi's
 * 1-minute candles for the markets the bot holds (and has traded lately), as 1-minute bars of the
 * Yes midpoint, the same rows the watch set writes live. Each market from its open (at most the last
 * 7 days), three days a request, one request per step and at most one every 2 seconds; then every
 * half hour what came since. Progress per market is saved in the `jobs` table, so a restart picks up
 * where it stopped.
 */

export type BackfillMarket = { ticker: string; series: string; open_time: Date | null }

export type KalshiBackfillDeps = {
  kalshi: Pick<Kalshi, "candles">
  /** Held and recently traded markets. */
  markets: () => BackfillMarket[]
  now?: () => number
  /** Between requests (tests: 0). */
  pauseMs?: number
}

export const BACKFILL_JOB = "kalshi_minute"
const DAY_MS = 86_400_000
const CHUNK_MS = 3 * DAY_MS
const LOOKBACK_MS = 7 * DAY_MS
/** Candles of the last minutes are still forming. */
const SETTLE_MS = 2 * 60_000

type State = { cursor: Record<string, number>; rows: number }

export const kalshiBackfillJob = (d: KalshiBackfillDeps): HistoryJob => {
  const now = d.now ?? Date.now
  let last = 0
  return {
    name: BACKFILL_JOB,
    repeatMs: 30 * 60_000,
    step: async (sql) => {
      const markets = d.markets()
      if (!markets.length) return { done: true, progress: "no held or traded markets" }
      const s = (await loadJob<State>(sql, BACKFILL_JOB))?.state ?? { cursor: {}, rows: 0 }
      const end = now() - SETTLE_MS
      const due = markets
        .map((m) => ({ m, from: s.cursor[m.ticker] ?? Math.max(m.open_time?.getTime() ?? 0, end - LOOKBACK_MS) }))
        .filter((x) => end - x.from >= 60_000)
        .sort((a, b) => a.from - b.from)[0]
      if (!due) return { done: true, progress: `${markets.length} markets up to date, ${s.rows.toLocaleString("en-US")} bars` }
      const wait = last + (d.pauseMs ?? 2_000) - now()
      if (wait > 0) await sleep(wait)
      last = now()
      const to = Math.min(end, due.from + CHUNK_MS)
      const candles = await d.kalshi.candles(due.m.series, due.m.ticker, due.from / 1000, to / 1000, 1)
      const n = await upsertBars(sql, candleBars(due.m.ticker, candles))
      s.rows += n
      s.cursor[due.m.ticker] = to
      // Forget markets no longer held or traded.
      const live = new Set(markets.map((m) => m.ticker))
      for (const t of Object.keys(s.cursor)) if (!live.has(t)) delete s.cursor[t]
      await saveJob(sql, BACKFILL_JOB, s)
      return { done: false, progress: `${due.m.ticker}: ${new Date(to).toISOString().slice(0, 16)}; ${s.rows.toLocaleString("en-US")} bars` }
    },
  }
}
