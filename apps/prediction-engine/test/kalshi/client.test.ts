import { fetchCall, json, mockFetch } from "@mb/engine-kit/testing/fetch"
import { describe, expect, it } from "vitest"
import { createKalshi, KalshiError } from "../../src/kalshi/client"
import candles from "../fixtures/kalshi/candles-hourly.json"
import event from "../fixtures/kalshi/event.json"
import page1 from "../fixtures/kalshi/markets-page-1.json"
import page2 from "../fixtures/kalshi/markets-page-2.json"
import orderbook from "../fixtures/kalshi/orderbook.json"
import series from "../fixtures/kalshi/series.json"
import settled from "../fixtures/kalshi/settled.json"

const kalshi = (onHealth?: (ok: boolean) => void) => createKalshi({ perSecond: 1_000, sleep: async () => undefined, onHealth: onHealth ? (h) => onHealth(h.ok) : undefined })

describe("the Kalshi client", () => {
  it("pages through the open markets without combos", async () => {
    const fetch = mockFetch(json(page1), json(page2))
    const pages = []
    for await (const page of kalshi().openMarketPages()) pages.push(page.map((m) => m.ticker))
    expect(pages.flat()).toHaveLength(page1.markets.length + page2.markets.length)
    const first = fetchCall(fetch, 0).url
    expect(first.toString()).toBe("https://api.elections.kalshi.com/trade-api/v2/markets?status=open&mve_filter=exclude&limit=1000")
    expect(fetchCall(fetch, 1).url.searchParams.get("cursor")).toBe(page1.cursor)
  })

  it("reads markets by ticker in batches of 100", async () => {
    const fetch = mockFetch(json({ markets: [] }), json({ markets: [] }), json({ markets: page1.markets.slice(0, 1) }))
    const tickers = Array.from({ length: 250 }, (_, i) => `KXA-26DEC07-${i}`)
    expect(await kalshi().marketsByTickers(tickers)).toHaveLength(1)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetchCall(fetch, 2).url.searchParams.get("tickers")!.split(",")).toHaveLength(50)
  })

  it("reads an order book as both sides' bids and asks, best first", async () => {
    mockFetch(json(orderbook))
    const book = await kalshi().orderbook("KXNFLGAME-26DEC03KCLAR-LAR")
    // The best Yes bid 46¢; the best Yes ask is 1 − the best No bid (53¢): 47¢.
    expect(book.yes_bids[0]).toEqual({ price: 0.46, size: 317687.24 })
    expect(book.yes_asks[0]).toEqual({ price: 0.47, size: 912730.33 })
    expect(book.yes_asks.map((l) => l.price)).toEqual([...book.yes_asks.map((l) => l.price)].sort((a, b) => a - b))
  })

  it("reads candles, series, an event and settled markets", async () => {
    const fetch = mockFetch(json(candles), json(series), json(event), json(settled))
    const k = kalshi()
    expect(await k.candles("KXNFLGAME", "KXNFLGAME-26DEC03KCLAR-LAR", 1_796_000_000, 1_796_100_000, 60)).toHaveLength(candles.candlesticks.length)
    expect(fetchCall(fetch, 0).url.toString()).toBe("https://api.elections.kalshi.com/trade-api/v2/series/KXNFLGAME/markets/KXNFLGAME-26DEC03KCLAR-LAR/candlesticks?start_ts=1796000000&end_ts=1796100000&period_interval=60")
    expect((await k.series()).map((s) => s.ticker)).toContain("KXNFLGAME")
    expect((await k.event("KXNFLGAME-26DEC03KCLAR"))!.event.title).toBe("Kansas City vs Los Angeles R")
    const s = await k.settledMarkets("KXNFLGAME", 1_790_000_000)
    expect(s.map((m) => [m.status, m.result])).toEqual(expect.arrayContaining([["finalized", "yes"], ["finalized", "no"]]))
    expect(fetchCall(fetch, 3).url.searchParams.get("status")).toBe("settled")
  })

  it("backs off on 429 and 5xx, answers null for an unknown market, and reports its health", async () => {
    const health: boolean[] = []
    mockFetch(new Response("", { status: 429 }), new Response("", { status: 503 }), json({ market: page1.markets[0] }), json({ error: { code: "not_found", message: "market not found" } }, { status: 404 }))
    const k = kalshi((ok) => health.push(ok))
    expect((await k.market(page1.markets[0]!.ticker))!.ticker).toBe(page1.markets[0]!.ticker)
    expect(await k.market("KXNOPE-1-X")).toBeNull()
    expect(health).toEqual([true, true])
    mockFetch(json({ error: { message: "bad cursor" } }, { status: 400 }))
    await expect(kalshi((ok) => health.push(ok)).series()).rejects.toBeInstanceOf(KalshiError)
  })
})
