import type { KalshiCandle } from "@mb/prediction-core/kalshi"
import { calibrationCell } from "@mb/prediction-core/models"
import { describe, expect, it } from "vitest"
import { buildCalibration, calibrationTable, candleTouch, touchesBeforeClose } from "../../src/bot/calibration"
import { fakeKalshi } from "../helpers/kalshi"
import { kalshiMarket } from "../helpers/factories"
import hourly from "../fixtures/kalshi/candles-hourly.json"

const candle = (end: number, bid: string, ask: string): KalshiCandle => ({ end_period_ts: end, yes_bid: { close_dollars: bid }, yes_ask: { close_dollars: ask } })

describe("calibration", () => {
  it("reads a two-sided touch no wider than 6¢ from a candle", () => {
    expect(candleTouch(candle(0, "0.4500", "0.4700"))).toEqual({ bid: 0.45, ask: 0.47 })
    expect(candleTouch(candle(0, "0.4000", "0.4700"))).toBeNull()
    expect(candleTouch(candle(0, "0.0000", "0.0200"))).toEqual({ bid: 0, ask: 0.02 })
    expect(candleTouch(undefined)).toBeNull()
    // Kalshi's real hourly candles.
    expect(candleTouch((hourly as { candlesticks: KalshiCandle[] }).candlesticks[0])).toEqual({ bid: 0.45, ask: 0.46 })
  })

  it("takes the candle nearest each horizon before the close, within 30 minutes", () => {
    const close = 1_000_000
    const t = touchesBeforeClose([candle(close - 3_600 + 600, "0.80", "0.82"), candle(close - 24 * 3_600 - 1_700, "0.50", "0.52"), candle(close - 6 * 3_600 - 2_000, "0.6", "0.62")], close)
    expect(t).toEqual({ "1": { bid: 0.8, ask: 0.82 }, "24": { bid: 0.5, ask: 0.52 } })
  })

  it("buckets the markets per category and for all, with the yes rate and each side's return after the fee", () => {
    const table = calibrationTable(
      [
        { category: "sports", series: "KXNFLGAME", ticker: "A", result: "yes", close: 0, touch: { "24": { bid: 0.44, ask: 0.46 } } },
        { category: "sports", series: "KXNFLGAME", ticker: "B", result: "no", close: 0, touch: { "24": { bid: 0.44, ask: 0.46 } } },
        { category: "weather", series: "KXHIGHNY", ticker: "C", result: "no", close: 0, touch: { "1": { bid: 0.04, ask: 0.05 } } },
      ],
      new Date("2026-12-03T08:00:00Z"),
    )
    expect(table.markets).toBe(3)
    expect(table.cells.sports!["24"]![4]).toEqual({ n: 2, yes_rate: 0.5, ev_buy_yes: 0.02, ev_buy_no: -0.08 })
    expect(table.cells.sports!["24"]![3]).toBeNull()
    expect(table.cells.all!["1"]![0]).toEqual({ n: 1, yes_rate: 0, ev_buy_yes: -0.07, ev_buy_no: 0.02 })
    // The shared lookup reads it: the category's cell needs 50 markets, else it takes "all"'s.
    expect(calibrationCell(table, "sports", 20, 0.45)).toBe(table.cells.all!["24"]![4])
  })

  it("reads settled markets and their candles from Kalshi, paced, and stops when aborted", async () => {
    const k = fakeKalshi()
    const close = Math.floor(Date.now() / 1000) - 86_400
    const m = { ...kalshiMarket("KXNFLGAME-26NOV30CARTB-CAR"), status: "finalized", result: "yes", close_time: new Date(close * 1000).toISOString() }
    k.settledBySeries.set("KXNFLGAME", [m, { ...m, ticker: "KXNFLGAME-26NOV30CARTB-TB", result: "" }])
    k.candleData.set(m.ticker, [candle(close - 3_600, "0.90", "0.92")])
    const table = await buildCalibration(k.client, { series: { sports: ["KXNFLGAME"] } })
    expect(table.markets).toBe(1)
    expect(table.cells.sports!["1"]![9]).toMatchObject({ n: 1, yes_rate: 1 })
    const aborted = new AbortController()
    aborted.abort()
    expect((await buildCalibration(k.client, { series: { sports: ["KXNFLGAME"] }, signal: aborted.signal })).markets).toBe(0)
  })
})
