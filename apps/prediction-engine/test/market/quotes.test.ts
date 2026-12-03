import { silentLogger } from "@mb/engine-kit/log"
import type { EngineEvent } from "@mb/prediction-core/events"
import { DEFAULT_SETTINGS, type Settings } from "@mb/prediction-core/settings"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { type MinuteBar, Quotes, type WatchSources } from "../../src/market/quotes"
import { Universe } from "../../src/market/universe"
import { eventsOf, makeBus } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { marketDoc, OTHER, TICKER } from "../helpers/factories"
import { fakeKalshi, type FakeKalshi } from "../helpers/kalshi"

const db = useTestDb()
let kalshi: FakeKalshi
let settings: Settings
let watch: WatchSources
let bars: MinuteBar[]
let clock: Date
let seen: EngineEvent[]
let universe: Universe
let quotes: Quotes

beforeEach(async () => {
  kalshi = fakeKalshi()
  settings = structuredClone(DEFAULT_SETTINGS)
  watch = { held: [], ordered: [], watched: [] }
  bars = []
  clock = new Date("2026-12-03T08:00:05Z")
  const bus = await makeBus(db.col)
  seen = []
  bus.subscribe((e) => seen.push(e))
  universe = new Universe({ kalshi: kalshi.client, col: db.col, bus, log: silentLogger, settings: () => settings, entitiesOf: () => [], tracked: () => [] })
  quotes = new Quotes({ kalshi: kalshi.client, universe, col: db.col, bus, log: silentLogger, settings: () => settings, watch: () => watch, bars: { add: (b) => bars.push(b) }, now: () => clock })
})

const list = async (ticker: string, f: Parameters<typeof marketDoc>[1] = {}) => {
  kalshi.setMarket(ticker, f)
  const doc = marketDoc(ticker, { ...f, quote_at: new Date(clock.getTime() - 10 * 60_000) })
  universe.put(doc)
  await db.col.markets.insertOne(doc)
  return doc
}

describe("the watch set", () => {
  it("polls held, ordered and watched markets first, then live edges, then the busiest, up to watch_size", async () => {
    await list(TICKER, { volume24h: 10 })
    await list(OTHER, { volume24h: 900_000 })
    await list("KXHIGHNY-26DEC03-B54.5", { volume24h: 5_000 })
    await list("KXEDGE-26DEC03-X", { volume24h: 1, edge: { outcome: "yes", edge: 0.06, price: 0.4 } })
    watch = { held: ["KXHELD-1-X"], ordered: ["KXORDER-1-X"], watched: ["KXWATCH-1-X"] }
    expect(quotes.watchSet()).toEqual(["KXHELD-1-X", "KXORDER-1-X", "KXWATCH-1-X", "KXEDGE-26DEC03-X", OTHER, "KXHIGHNY-26DEC03-B54.5", TICKER])
    settings.universe.watch_size = 50
    expect(quotes.watchSet()).toHaveLength(7)
  })

  it("updates the markets in memory and in the collection, streams changed quotes, and returns the moves", async () => {
    await list(TICKER, { bid: 0.45, ask: 0.47 })
    kalshi.setQuote(TICKER, 0.5, 0.52)
    const moves = await quotes.poll()
    expect(moves).toEqual([expect.objectContaining({ ticker: TICKER, mid: 0.51, prevMid: 0.46, status: "active" })])
    expect(universe.get(TICKER)).toMatchObject({ yes_bid: 0.5, yes_ask: 0.52, quote_at: clock })
    expect(await db.col.markets.findOne({ _id: TICKER })).toMatchObject({ yes_bid: 0.5, yes_ask: 0.52 })
    expect(eventsOf(seen, "market.ticker")).toEqual([{ symbol: TICKER, price: 0.51, bid: 0.5, ask: 0.52, change: 0.06 }])
    expect(quotes.quote(TICKER)).toMatchObject({ yes_bid: 0.5 })
    // Nothing changed: no event.
    await quotes.poll()
    expect(eventsOf(seen, "market.ticker")).toHaveLength(1)
  })

  it("builds each market's 1-minute bar of the Yes midpoint for the history store", async () => {
    await list(TICKER, { bid: 0.45, ask: 0.47 })
    await quotes.poll()
    clock = new Date("2026-12-03T08:00:35Z")
    kalshi.setQuote(TICKER, 0.49, 0.51)
    kalshi.markets.get(TICKER)!.volume_fp = "100250.00"
    await quotes.poll()
    expect(bars).toEqual([])
    clock = new Date("2026-12-03T08:01:05Z")
    kalshi.setQuote(TICKER, 0.47, 0.49)
    await quotes.poll()
    expect(bars).toEqual([{ symbol: TICKER, t: Date.parse("2026-12-03T08:00:00Z"), open: 0.46, high: 0.5, low: 0.46, close: 0.5, volume: 250, source: "kalshi" }])
    // A market that leaves the watch set has its bar closed at the next minute.
    kalshi.markets.delete(TICKER)
    clock = new Date("2026-12-03T08:02:05Z")
    await quotes.poll()
    expect(bars).toHaveLength(2)
  })

  it("records a market's result when Kalshi settles it", async () => {
    await list(TICKER)
    kalshi.settle(TICKER, "yes")
    await quotes.poll()
    expect(await db.col.markets.findOne({ _id: TICKER })).toMatchObject({ status: "finalized", result: { value: "yes" } })
  })

  it("reads a fresh quote from Kalshi when the watch set has none, and caches books briefly", async () => {
    kalshi.setMarket("KXNEW-1-X", { bid: 0.3, ask: 0.32 })
    expect(quotes.quote("KXNEW-1-X")).toBeNull()
    expect(await quotes.fresh("KXNEW-1-X")).toMatchObject({ yes_bid: 0.3, yes_ask: 0.32 })
    const orderbook = vi.mocked(kalshi.client.orderbook)
    await quotes.book("KXNEW-1-X")
    await quotes.book("KXNEW-1-X")
    expect(orderbook).toHaveBeenCalledTimes(1)
    clock = new Date(clock.getTime() + 10_000)
    await quotes.book("KXNEW-1-X")
    expect(orderbook).toHaveBeenCalledTimes(2)
  })
})
