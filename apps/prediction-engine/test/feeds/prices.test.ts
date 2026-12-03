import { silentLogger } from "@mb/engine-kit/log"
import { describe, expect, it } from "vitest"
import { KrakenFeed, ohlcUrl, parseOhlc, parseTicker, tickerUrl } from "../../src/feeds/kraken"
import { chartUrl, parseChart, YAHOO_HEADERS, YahooFeed } from "../../src/feeds/yahoo"
import { fakeFetch, fixture, fixtureText } from "../models/helpers"

const AT = new Date("2026-12-03T07:50:00Z")

describe("Kraken", () => {
  it("parses the ticker's mid and the 5-minute closes under Kraken's own pair names", () => {
    const prices = parseTicker(fixture("kraken-ticker.json"), ["XBTUSD", "ETHUSD", "SOLUSD", "XRPUSD", "XDGUSD"])
    expect(prices.XBTUSD).toBeCloseTo((56247.8 + 56247.7) / 2, 2)
    expect(prices.ETHUSD).toBeCloseTo(1575.665, 2)
    expect(Object.keys(prices)).toHaveLength(5)
    const rows = parseOhlc(fixture("kraken-ohlc-xbtusd.json"), "XBTUSD")
    expect(rows).toHaveLength(300)
    expect(rows[1]!.t - rows[0]!.t).toBe(300_000)
    expect(rows.at(-1)!.close).toBe(56259)
    expect(() => parseTicker({ error: ["EQuery:Unknown asset pair"] }, ["XBTUSD"])).toThrow(/Unknown asset pair/)
  })

  it("polls the spot every 15 s in one request and the candles less often, only for wanted coins", async () => {
    const { request, calls } = fakeFetch([
      [/Ticker/, fixtureText("kraken-ticker.json")],
      [/OHLC\?pair=XBTUSD&interval=5/, fixtureText("kraken-ohlc-xbtusd.json")],
      [/OHLC\?pair=XBTUSD&interval=60/, fixtureText("kraken-ohlc-xbtusd.json")],
    ])
    const feed = new KrakenFeed(request, silentLogger)
    await feed.tick(AT)
    expect(calls).toEqual([])
    feed.want(["BTC", "GOLD"])
    await feed.tick(AT)
    expect(calls.map((c) => c.url)).toEqual([tickerUrl(["XBTUSD"]), ohlcUrl("XBTUSD")])
    expect(feed.spot("BTC")).toEqual({ price: expect.closeTo(56247.75, 2), at: AT })
    expect(feed.closes("BTC")).toHaveLength(288)
    await feed.tick(new Date(AT.getTime() + 5_000))
    expect(calls).toHaveLength(3) // the hourly candles, on their own tick
    expect(feed.hourlyCloses("BTC")).toHaveLength(299)
    await feed.tick(new Date(AT.getTime() + 10_000))
    expect(calls).toHaveLength(3) // nothing due
    await feed.tick(new Date(AT.getTime() + 16_000))
    expect(calls.at(-1)!.url).toBe(tickerUrl(["XBTUSD"]))
    expect(feed.status.health().state).toBe("ok")
  })
})

describe("Yahoo charts", () => {
  it("parses the index's price, today's session and its 5-minute closes", () => {
    const c = parseChart(fixture("yahoo-chart-gspc.json"), AT)
    expect(c.symbol).toBe("^GSPC")
    expect(c.price).toBe(7401.26)
    expect(c.priceAt.toISOString()).toBe("2026-12-02T21:29:45.000Z")
    expect(c.session).toEqual({ start: new Date("2026-12-03T14:30:00Z"), end: new Date("2026-12-03T21:00:00Z") })
    expect(c.bars).toHaveLength(157)
    const ng = parseChart(fixture("yahoo-chart-ngf.json"), AT)
    expect(ng.symbol).toBe("NG=F")
    expect(ng.price).toBe(3.488)
    expect(() => parseChart({ chart: { result: null, error: { code: "Not Found" } } }, AT)).toThrow(/Not Found/)
  })

  it("sends a browser User-Agent and asks for JSON (Yahoo answers 429 otherwise), every minute in session", async () => {
    const { request, calls } = fakeFetch([[/finance\.yahoo\.com/, fixtureText("yahoo-chart-gspc.json")]])
    let open = true
    const feed = new YahooFeed(request, silentLogger, () => open)
    feed.want(["^GSPC"])
    await feed.tick(AT)
    expect(calls[0]).toEqual({ url: chartUrl("^GSPC"), headers: YAHOO_HEADERS })
    expect(calls[0]!.url).toBe("https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?interval=5m&range=2d")
    expect(feed.chart("^GSPC")?.price).toBe(7401.26)
    await feed.tick(new Date(AT.getTime() + 61_000))
    expect(calls).toHaveLength(2)
    open = false
    await feed.tick(new Date(AT.getTime() + 122_000))
    await feed.tick(new Date(AT.getTime() + 200_000))
    expect(calls).toHaveLength(3) // closed: every 15 minutes
  })
})
