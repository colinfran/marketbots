import { silentLogger } from "@mb/engine-kit/log"
import type { KalshiEvent, KalshiMarket, KalshiSeries } from "@mb/prediction-core/kalshi"
import type { MarketDoc } from "@mb/prediction-core/markets"
import { DEFAULT_SETTINGS, type Settings } from "@mb/prediction-core/settings"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { type EntityInput, Universe } from "../../src/market/universe"
import events from "../fixtures/kalshi/events.json"
import page1 from "../fixtures/kalshi/markets-page-1.json"
import page2 from "../fixtures/kalshi/markets-page-2.json"
import series from "../fixtures/kalshi/series.json"
import { eventsOf, makeBus } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { fairValue } from "../helpers/factories"
import { fakeKalshi, type FakeKalshi } from "../helpers/kalshi"
import type { EngineEvent } from "@mb/prediction-core/events"

const db = useTestDb()
const NOW = new Date("2026-12-03T08:00:00Z")
let kalshi: FakeKalshi
let settings: Settings
let tracked: string[]
let alpacaSeries: string[] | null
let set: EntityInput[]

const universe = async (over: Partial<ConstructorParameters<typeof Universe>[0]> = {}) => {
  const bus = await makeBus(db.col)
  const seen: EngineEvent[] = []
  bus.subscribe((e) => seen.push(e))
  const models = { want: vi.fn(), price: (m: MarketDoc) => (m._id === "KXNFLGAME-26DEC03KCLAR-LAR" ? fairValue(0.6) : null) }
  const u = new Universe({
    kalshi: kalshi.client,
    alpacaSeries: alpacaSeries ? async () => alpacaSeries! : null,
    col: db.col,
    bus,
    log: silentLogger,
    settings: () => settings,
    entitiesOf: (m) => (m.series_ticker === "KXNFLGAME" ? [`team:nfl:${m.yes_sub_title?.toLowerCase().replace(/\W+/g, "-")}`] : []),
    entityIndex: { setMarkets: (m) => (set = m) },
    models,
    tracked: () => tracked,
    held: () => ["KXNFLGAME-26DEC03KCLAR-LAR"],
    now: () => NOW,
    ...over,
  })
  return { u, seen, models }
}

beforeEach(() => {
  kalshi = fakeKalshi()
  kalshi.pages = [page1.markets as KalshiMarket[], page2.markets as KalshiMarket[]]
  kalshi.seriesList = series.series as KalshiSeries[]
  kalshi.events = events.events as KalshiEvent[]
  settings = structuredClone(DEFAULT_SETTINGS)
  tracked = []
  alpacaSeries = null
  set = []
})

describe("the universe", () => {
  it("keeps Kalshi's tradable open markets with their category, event, entities, fair value and edge", async () => {
    const { u, seen, models } = await universe()
    // Ten markets on the pages; the combo (a parlay) is never counted.
    const stats = await u.refresh()
    expect(stats).toMatchObject({ markets: 9, tradable: 6, modeled: 1, with_edge: 1, last_universe_at: NOW, last_error: null })
    const stored = await db.col.markets.find().sort({ _id: 1 }).toArray()
    expect(stored.map((m) => m._id)).toEqual([
      "KXBTCD-26DEC0317-T57499.99",
      "KXHIGHNY-26DEC03-B54.5",
      "KXNFLGAME-26DEC03KCLAR-KC",
      "KXNFLGAME-26DEC03KCLAR-LAR",
      "KXNFLGAME-26DEC07DALSEA-DAL",
      "KXNFLGAME-26DEC07DALSEA-SEA",
    ])
    const lar = stored.find((m) => m._id === "KXNFLGAME-26DEC03KCLAR-LAR")!
    expect(lar).toMatchObject({ category: "sports", tags: ["Football"], event_title: "Kansas City vs Los Angeles R", tradable: true, reason: null, entities: ["team:nfl:los-angeles-r"], fair: { p_yes: 0.6 }, edge: { outcome: "yes", edge: 0.11, price: 0.47 } })
    expect(stored.find((m) => m._id === "KXHIGHNY-26DEC03-B54.5")).toMatchObject({ category: "weather", event_title: "Highest temperature in NYC on Dec 3, 2026?" })
    expect(models.want).toHaveBeenCalledWith(expect.any(Array), ["KXNFLGAME-26DEC03KCLAR-LAR"])
    expect(set).toHaveLength(6)
    expect(u.get("KXNFLGAME-26DEC03KCLAR-LAR")!.edge!.edge).toBe(0.11)
    expect(eventsOf(seen, "market.universe")).toEqual([{ markets: 9, tradable: 6, modeled: 1, with_edge: 1 }])
    expect(u.health().state).toBe("ok")
  })

  it("keeps tracked markets whatever the filters say, and marks markets that left as not tradable", async () => {
    tracked = ["KXHIGHNY-26DEC03-T54"]
    const { u } = await universe()
    await u.refresh()
    expect(await db.col.markets.findOne({ _id: "KXHIGHNY-26DEC03-T54" })).toMatchObject({ tradable: false, reason: "Yes at 2.5¢, outside 4¢–96¢" })
    // The next refresh: the DAL/SEA game is gone from the open list, and the KC/LAR game's book widened.
    const wide = (page1.markets as KalshiMarket[]).filter((m) => !m.ticker.startsWith("KXNFLGAME-26DEC07")).map((m) => (m.ticker === "KXNFLGAME-26DEC03KCLAR-KC" ? { ...m, yes_bid_dollars: "0.4000", yes_ask_dollars: "0.5000" } : m))
    kalshi.pages = [wide]
    const later = new Date(NOW.getTime() + 600_000)
    ;(u as unknown as { now: () => Date }).now = () => later
    await u.refresh()
    expect(await db.col.markets.findOne({ _id: "KXNFLGAME-26DEC07DALSEA-SEA" })).toMatchObject({ tradable: false, reason: "no longer open on Kalshi" })
    expect(await db.col.markets.findOne({ _id: "KXNFLGAME-26DEC03KCLAR-KC" })).toMatchObject({ tradable: false, reason: "spread 10¢ wider than 6¢", yes_bid: 0.4, yes_ask: 0.5 })
    expect(u.get("KXNFLGAME-26DEC07DALSEA-SEA")).toBeUndefined()
    expect(u.get("KXHIGHNY-26DEC03-T54")).toBeDefined()
  })

  it("trades only series Alpaca lists, once its list is known", async () => {
    alpacaSeries = ["KXNFLGAME"]
    const { u } = await universe()
    expect(await u.refresh()).toMatchObject({ tradable: 4 })
    expect(u.alpacaSeries!.has("KXNFLGAME")).toBe(true)
  })

  it("loads what was stored at startup, and records a failed refresh", async () => {
    const { u } = await universe()
    await u.refresh()
    const { u: fresh } = await universe()
    expect(await fresh.load()).toBe(6)
    expect(fresh.get("KXNFLGAME-26DEC03KCLAR-KC")).toBeDefined()
    kalshi.pageErrors.push(new Error("Kalshi GET /markets failed (503)"))
    await expect(fresh.refresh()).rejects.toThrow("503")
    expect(fresh.health()).toMatchObject({ state: "down", last_error: "Kalshi GET /markets failed (503)" })
  })
})
