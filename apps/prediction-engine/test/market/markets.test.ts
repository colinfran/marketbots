import type { KalshiMarket } from "@mb/prediction-core/kalshi"
import { DEFAULT_SETTINGS } from "@mb/prediction-core/settings"
import { describe, expect, it } from "vitest"
import { candleBars, candlePoint, chartBars } from "../../src/market/charts"
import { isPlainBinary, kalshiResult, quoteOfKalshi, toMarketDoc, untradableReason } from "../../src/market/markets"
import page1 from "../fixtures/kalshi/markets-page-1.json"
import page2 from "../fixtures/kalshi/markets-page-2.json"
import settled from "../fixtures/kalshi/settled.json"
import candles from "../fixtures/kalshi/candles-hourly.json"
import { fakeKalshi } from "../helpers/kalshi"

const NOW = new Date("2026-12-03T08:00:00Z")
const all = [...page1.markets, ...page2.markets] as KalshiMarket[]
const byTicker = (t: string) => all.find((m) => m.ticker === t)!
const doc = (t: string) => toMarketDoc(byTicker(t), { series: { category: t.startsWith("KXHIGH") ? "weather" : t.startsWith("KXBTC") ? "crypto" : t.startsWith("KXRT") ? "entertainment" : "sports", tags: [], title: "" }, event: { title: "Kansas City vs Los Angeles R", category: null } }, NOW)

describe("Kalshi's markets as the bot's", () => {
  it("reads a real market's terms and touch", () => {
    const m = doc("KXNFLGAME-26DEC03KCLAR-LAR")
    expect(m).toMatchObject({
      _id: "KXNFLGAME-26DEC03KCLAR-LAR",
      event_ticker: "KXNFLGAME-26DEC03KCLAR",
      series_ticker: "KXNFLGAME",
      category: "sports",
      title: "Los Angeles R wins",
      yes_sub_title: "Los Angeles R",
      event_title: "Kansas City vs Los Angeles R",
      yes_bid: 0.46,
      yes_ask: 0.47,
      last: 0.47,
      previous: 0.45,
      volume_24h: 578560.2,
      open_interest: 912816.16,
      status: "active",
      result: null,
      close_time: new Date("2026-12-06T01:15:00Z"),
      occurs_at: new Date("2026-12-04T04:15:00Z"),
      expires_at: new Date("2026-12-13T01:15:00Z"),
    })
    expect(m.rules).toMatch(/^If Los Angeles R wins the Kansas City vs Los Angeles R Pro Football game/)
  })

  it("reads no bid at 0 and no ask at $1 as none", () => {
    const q = quoteOfKalshi({ ...byTicker("KXNFLGAME-26DEC03KCLAR-LAR"), yes_bid_dollars: "0.0000", yes_ask_dollars: "1.0000" })
    expect([q.yes_bid, q.yes_ask]).toEqual([null, null])
  })

  it("drops combos (parlays) and scalar markets", () => {
    expect(all.filter((m) => !isPlainBinary(m)).map((m) => m.ticker)).toEqual(["KXMVECROSSCATEGORY-S2026CUERXF6Q235HNLPU-NZAZDNKCC"])
    expect(isPlainBinary({ market_type: "scalar", event_ticker: "KXA-1" })).toBe(false)
  })

  it("applies the universe's filters, with the reason", () => {
    const s = structuredClone(DEFAULT_SETTINGS)
    const reasons = Object.fromEntries(all.filter(isPlainBinary).map((m) => [m.ticker, untradableReason(doc(m.ticker), s, null, NOW)]))
    expect(reasons).toEqual({
      "KXNFLGAME-26DEC03KCLAR-LAR": null,
      "KXNFLGAME-26DEC03KCLAR-KC": null,
      "KXNFLGAME-26DEC07DALSEA-SEA": null,
      "KXNFLGAME-26DEC07DALSEA-DAL": null,
      "KXHIGHNY-26DEC03-B54.5": null,
      "KXHIGHNY-26DEC03-T54": "Yes at 2.5¢, outside 4¢–96¢",
      "KXBTCD-26DEC0317-T57499.99": null,
      "KXRT-CHI-80": "thin: 123 traded in 24 h, 110 open",
      "KXNBA3PT-26DEC03WASMIA-WASTYOUNG3-3": "thin: 0 traded in 24 h, 0 open",
    })
    expect(untradableReason(doc("KXNFLGAME-26DEC03KCLAR-LAR"), s, new Set(["KXHIGHNY"]), NOW)).toBe("not listed on Alpaca")
    s.universe.categories = ["weather"]
    expect(untradableReason(doc("KXNFLGAME-26DEC03KCLAR-LAR"), s, null, NOW)).toBe("sports is not a category the bot trades")
    expect(untradableReason(doc("KXBTCD-26DEC0317-T57499.99"), structuredClone(DEFAULT_SETTINGS), null, new Date("2026-12-03T21:50:00Z"))).toBe("closes in 10 min (minimum 15)")
  })

  it("reads results: yes, no, and a void's split value", () => {
    expect(settled.markets.map((m) => kalshiResult(m as KalshiMarket)?.value)).toEqual(["no", "yes", "yes", "no"])
    expect(kalshiResult({ status: "active", result: "" })).toBeNull()
    expect(kalshiResult({ status: "finalized", result: "", settlement_value_dollars: "0.5000" })).toEqual({ value: "void", yes_payout: 0.5 })
    expect(kalshiResult({ status: "finalized", result: "void" })).toEqual({ value: "void", yes_payout: null })
  })
})

describe("charts from candles", () => {
  it("plots the Yes midpoint of Kalshi's real candles", () => {
    const first = candles.candlesticks[0]!
    expect(candlePoint(first)).toEqual({ t: first.end_period_ts * 1000, p: 0.455, v: 1201.75 })
    const bars = candleBars("KXNFLGAME-26DEC03KCLAR-LAR", candles.candlesticks)
    expect(bars[0]).toMatchObject({ symbol: "KXNFLGAME-26DEC03KCLAR-LAR", t: first.end_period_ts * 1000 - 60_000, close: 0.455, source: "kalshi" })
    expect(bars.every((b) => b.low <= b.open && b.low <= b.close && b.high >= b.open && b.high >= b.close)).toBe(true)
  })

  it("reads three ranges of candles", async () => {
    const k = fakeKalshi()
    k.candleData.set("KXA-1-X", candles.candlesticks)
    const end = new Date((candles.candlesticks.at(-1)!.end_period_ts + 60) * 1000)
    const chart = await chartBars(k.client, { ticker: "KXA-1-X", series: "KXA", open_time: null }, end)
    expect(chart.ranges.ALL).toHaveLength(candles.candlesticks.length)
    expect(k.client.candles).toHaveBeenCalledTimes(3)
    expect(chart.as_of).toBe(end.toISOString())
  })
})
