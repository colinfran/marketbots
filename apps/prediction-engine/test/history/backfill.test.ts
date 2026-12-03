import { loadJob } from "@mb/history/jobs"
import { migrate } from "@mb/history/migrations"
import { pglite } from "@mb/history/testing"
import type { KalshiCandle } from "@mb/prediction-core/kalshi"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { BACKFILL_JOB, kalshiBackfillJob } from "../../src/history/backfill"
import { fakeKalshi } from "../helpers/kalshi"

const NOW = Date.parse("2026-12-03T08:00:00Z")
const MIN = 60_000

describe("Kalshi candles backfill", () => {
  let sql: ReturnType<typeof pglite>
  beforeEach(async () => {
    sql = pglite()
    await migrate(sql)
  })
  afterEach(async () => {
    await sql.close()
  })

  it("writes held markets' 1-minute candles as bars, three days a step, and resumes from its cursor", async () => {
    const k = fakeKalshi()
    const open = new Date(NOW - 4 * 86_400_000)
    const candles: KalshiCandle[] = [0, 1, 2].map((i) => ({ end_period_ts: (open.getTime() + (i + 1) * MIN) / 1000, volume_fp: "5.00", yes_bid: { close_dollars: "0.4500", open_dollars: "0.4400", high_dollars: "0.4600", low_dollars: "0.4300" }, yes_ask: { close_dollars: "0.4700", open_dollars: "0.4600", high_dollars: "0.4800", low_dollars: "0.4500" } }))
    k.candleData.set("KXA-26DEC07-X", candles)
    const job = kalshiBackfillJob({ kalshi: k.client, markets: () => [{ ticker: "KXA-26DEC07-X", series: "KXA", open_time: open }], now: () => NOW, pauseMs: 0 })
    const first = await job.step(sql)
    expect(first.done).toBe(false)
    const rows = (await sql.query<{ symbol: string; close: number; open: number; high: number; low: number }>("select symbol, open, high, low, close from bars_1m order by t")).rows
    expect(rows).toHaveLength(3)
    expect(rows[0]).toEqual({ symbol: "KXA-26DEC07-X", open: 0.45, high: 0.47, low: 0.44, close: 0.46 })
    expect((await loadJob<{ cursor: Record<string, number> }>(sql, BACKFILL_JOB))!.state.cursor["KXA-26DEC07-X"]).toBe(open.getTime() + 3 * 86_400_000)
    await job.step(sql)
    expect(await job.step(sql)).toMatchObject({ done: true })
  })

  it("is done at once without held markets", async () => {
    const job = kalshiBackfillJob({ kalshi: fakeKalshi().client, markets: () => [], now: () => NOW, pauseMs: 0 })
    expect(await job.step(sql)).toEqual({ done: true, progress: "no held or traded markets" })
  })
})
