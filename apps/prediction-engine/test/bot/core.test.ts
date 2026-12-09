import type { FairValue, MarketDoc } from "@mb/prediction-core/markets"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { EdgeCore, type ReviewCandidate } from "../../src/bot/core"
import { recordForecast, resolveForecasts } from "../../src/bot/ledger"
import { fakeBroker, type FakeBroker } from "../helpers/broker"
import { eventsOf, makeWorld, type World } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { fairValue, OTHER, TICKER } from "../helpers/factories"

const db = useTestDb()
let w: World
let broker: FakeBroker
let fairs: Map<string, FairValue>
let reviews: ReviewCandidate[]
let busy: boolean
let core: EdgeCore

beforeEach(async () => {
  broker = fakeBroker()
  fairs = new Map()
  reviews = []
  busy = false
  const models = { want: vi.fn(), price: (m: MarketDoc) => fairs.get(m._id) ?? null }
  w = await makeWorld(db.col, { broker, models })
  await w.market(TICKER, { bid: 0.45, ask: 0.47 })
  await w.market(OTHER, { bid: 0.51, ask: 0.53 })
  core = new EdgeCore(w.ctx, { models, exec: w.exec, universe: w.universe, busy: () => busy, onReview: (c) => reviews.push(c) })
})

describe("the edge core", () => {
  it("prices the universe, keeps fair values and edges on the markets, and buys the best edge", async () => {
    fairs.set(TICKER, fairValue(0.6))
    fairs.set(OTHER, fairValue(0.4))
    const pass = await core.tick()
    // 60% − 47¢ − 2¢ = 11¢ on SEA's Yes; on DAL's market 60% No at 1 − 51¢ = 49¢: 9¢. The event's cap has room for both.
    expect(pass).toMatchObject({ priced: 2, candidates: 2, entries: 2 })
    expect(await db.col.markets.findOne({ _id: TICKER })).toMatchObject({ fair: { model: "sports", p_yes: 0.6 }, edge: { outcome: "yes", edge: 0.11, price: 0.47 } })
    expect(w.universe.get(OTHER)!.edge).toEqual({ outcome: "no", edge: 0.09, price: 0.49 })
    const d = await db.col.decisions.findOne({ symbol: TICKER })
    expect(d).toMatchObject({ decider: "core", model: "sports", trigger_kind: "core", status: "executed", probability: 0.6 })
    expect(d!.rationale).toBe("Sportsbook consensus: 60% for Yes, which Kalshi sells at 47¢: +11¢ after the fee (confidence 80%).")
    expect(d!.evidence).toEqual(["book: DraftKings", "moneyline: -150 / +130"])
    expect(eventsOf(w.events, "model.edge")).toEqual(expect.arrayContaining([expect.objectContaining({ symbol: TICKER, acted: true })]))
  })

  it("doesn't trade a model left out of core.models: it records a forecast to score it, every 6 hours at most", async () => {
    fairs.set(TICKER, fairValue(0.6, { model: "weather" }))
    const pass = await core.tick()
    expect(pass).toMatchObject({ candidates: 1, entries: 0 })
    expect(await db.col.decisions.countDocuments()).toBe(0)
    expect(broker.submitted).toHaveLength(0)
    expect(await db.col.forecasts.find().toArray()).toEqual([expect.objectContaining({ symbol: TICKER, source: "weather", decision_id: null, p_yes: 0.6, market_p_yes: 0.46 })])
    await core.tick()
    expect(await db.col.forecasts.countDocuments()).toBe(1)
    // Nor does a big edge from it wake the agent.
    fairs.set(OTHER, fairValue(0.9, { model: "weather" }))
    await core.tick()
    expect(reviews).toHaveLength(0)
    // Once the owner adds it, the core trades it.
    w.settings.current.core.models = ["sports", "levels", "weather"]
    expect(await core.tick()).toMatchObject({ entries: 1 })
  })

  it("trades the volatility model's crypto markets but only scores its S&P 500 and Nasdaq-100 ones while index_entries is off", async () => {
    const spx = "KXINXU-26DEC09H1600-T7299.9999"
    const btc = "KXBTCD-26DEC0917-T49999.99"
    await w.market(spx, { bid: 0.45, ask: 0.47, series_ticker: "KXINXU", event_ticker: "KXINXU-26DEC09H1600", category: "financials" })
    await w.market(btc, { bid: 0.45, ask: 0.47, series_ticker: "KXBTCD", event_ticker: "KXBTCD-26DEC0917", category: "crypto" })
    const levels = { model: "levels" as const, inputs: { asset: "S&P 500" } }
    fairs.set(spx, fairValue(0.6, levels))
    fairs.set(btc, fairValue(0.6, levels))
    expect(w.settings.current.models.levels.index_entries).toBe(false)
    expect(await core.tick()).toMatchObject({ candidates: 2, entries: 1 })
    expect(await db.col.decisions.find({}, { projection: { symbol: 1, status: 1 } }).toArray()).toEqual([expect.objectContaining({ symbol: btc, status: "executed" })])
    expect(await db.col.forecasts.findOne({ symbol: spx })).toMatchObject({ source: "levels", category: "financials", decision_id: null, p_yes: 0.6 })
    expect(eventsOf(w.events, "model.edge").find((e) => e.symbol === spx)).toMatchObject({ acted: false, reason: expect.stringContaining("models.levels.index_entries") })
    // Back on: the core trades them again.
    w.settings.current.models.levels.index_entries = true
    expect(await core.tick()).toMatchObject({ entries: 1 })
    expect(await db.col.decisions.findOne({ symbol: spx })).toMatchObject({ status: "executed", model: "levels" })
  })

  it("judges a model's skill per category: the volatility model's poor index record doesn't stop its crypto trades", async () => {
    w.settings.current.core.skill_min_forecasts = 10
    w.settings.current.core.skill_window = 20
    w.settings.current.models.levels.index_entries = true
    for (let i = 0; i < 10; i++) {
      await recordForecast(db.col, { symbol: `KXINXU-26DEC01H1600-${i}`, event_ticker: "KXINXU-26DEC01H1600", category: "financials", source: "levels", decision_id: null, p_yes: 0.9, market_p_yes: 0.5, close_time: new Date() })
      await resolveForecasts(db.col, `KXINXU-26DEC01H1600-${i}`, "no")
    }
    const spx = "KXINXU-26DEC09H1600-T7299.9999"
    const btc = "KXBTCD-26DEC0917-T49999.99"
    await w.market(spx, { bid: 0.45, ask: 0.47, series_ticker: "KXINXU", event_ticker: "KXINXU-26DEC09H1600", category: "financials" })
    await w.market(btc, { bid: 0.45, ask: 0.47, series_ticker: "KXBTCD", event_ticker: "KXBTCD-26DEC0917", category: "crypto" })
    fairs.set(spx, fairValue(0.6, { model: "levels" }))
    fairs.set(btc, fairValue(0.6, { model: "levels" }))
    expect(await core.tick()).toMatchObject({ entries: 1 })
    expect(await db.col.decisions.find({}, { projection: { symbol: 1 } }).toArray()).toEqual([expect.objectContaining({ symbol: btc })])
    expect(eventsOf(w.events, "model.edge").find((e) => e.symbol === spx)).toMatchObject({ acted: false, reason: expect.stringMatching(/^skill gate: its last 10 resolved forecasts scored worse/) })
  })

  it("tries no order outside Alpaca's hours, and still prices the markets", async () => {
    fairs.set(TICKER, fairValue(0.6))
    broker.clockOpen = false
    expect(await core.tick()).toMatchObject({ priced: 1, entries: 0 })
    expect(await db.col.decisions.countDocuments()).toBe(0)
    expect(broker.submitted).toHaveLength(0)
    expect(w.universe.get(TICKER)!.fair).toMatchObject({ p_yes: 0.6 })
  })

  it("hands an edge it won't take alone to the agent: low confidence, or over review_above", async () => {
    fairs.set(TICKER, fairValue(0.6, { confidence: 0.4 }))
    fairs.set(OTHER, fairValue(0.8))
    await core.tick()
    expect(reviews.map((r) => [r.ticker, r.reason])).toEqual([
      [OTHER, "an edge of +25¢ is over +15¢: the model may have missed something"],
      [TICKER, "the model's confidence 40% is below the core's 60%"],
    ])
    expect(await db.col.decisions.countDocuments()).toBe(0)
    expect(core.reviews).toHaveLength(2)
    // Once an hour per market.
    await core.tick()
    expect(reviews).toHaveLength(2)
  })

  it("stops a model whose forecasts score worse than the market (the skill gate)", async () => {
    w.settings.current.core.skill_min_forecasts = 10
    w.settings.current.core.skill_window = 20
    for (let i = 0; i < 10; i++) {
      await recordForecast(db.col, { symbol: `KXOLD-26NOV01-${i}`, event_ticker: "KXOLD-26NOV01", category: "sports", source: "sports", decision_id: null, p_yes: 0.9, market_p_yes: 0.5, close_time: new Date() })
      await resolveForecasts(db.col, `KXOLD-26NOV01-${i}`, "no")
    }
    fairs.set(TICKER, fairValue(0.6))
    expect(await core.tick()).toMatchObject({ entries: 0 })
    expect(await db.col.decisions.countDocuments()).toBe(0)
    expect(eventsOf(w.events, "model.edge")[0]).toMatchObject({ acted: false, reason: expect.stringMatching(/^skill gate: its last 10 resolved forecasts scored worse/) })
  })

  it("doesn't retry a refused market for a while, and waits for an agent episode", async () => {
    fairs.set(TICKER, fairValue(0.6))
    w.state.state.status = "paused"
    await core.tick()
    expect(await db.col.decisions.countDocuments()).toBe(1)
    await core.tick()
    expect(await db.col.decisions.countDocuments()).toBe(1)
    busy = true
    expect(await core.tick()).toBeNull()
  })

  it("only prices when switched off", async () => {
    w.settings.current.core.enabled = false
    fairs.set(TICKER, fairValue(0.6))
    expect(await core.tick()).toMatchObject({ priced: 1, entries: 0 })
    expect(w.universe.get(TICKER)!.edge).toMatchObject({ edge: 0.11 })
    expect(await db.col.decisions.countDocuments()).toBe(0)
  })

  it("never sells: it holds when the model turns against a position, and when the bid passes the model", async () => {
    fairs.set(TICKER, fairValue(0.6))
    await core.tick()
    expect(broker.holdings.get(TICKER)).toMatchObject({ qty: 2_040 })
    const sent = broker.submitted.length
    // The bid at 66¢, 4¢ over the model's 60% after the fee: it used to take that gain.
    w.move(TICKER, 0.66, 0.67)
    await core.tick()
    // The model down to 30% and the bid to 20¢: it used to sell this as "turned against it".
    fairs.set(TICKER, fairValue(0.3))
    w.move(TICKER, 0.2, 0.22)
    await core.tick()
    expect(broker.submitted.length).toBe(sent)
    expect(broker.holdings.get(TICKER)).toMatchObject({ qty: 2_040 })
    expect(await db.col.decisions.countDocuments({ action: "sell" })).toBe(0)
  })

  it("keeps each of its positions' probability on the plan, for its side, even outside Alpaca's hours", async () => {
    fairs.set(OTHER, fairValue(0.4))
    await core.tick()
    expect(await db.col.plans.findOne({ symbol: OTHER })).toMatchObject({ outcome: "no", probability: 0.6 })
    fairs.set(OTHER, fairValue(0.55))
    await core.tick()
    expect(await db.col.plans.findOne({ symbol: OTHER })).toMatchObject({ probability: 0.45 })
    broker.clockOpen = false
    fairs.set(OTHER, fairValue(0.7))
    await core.tick()
    expect(await db.col.plans.findOne({ symbol: OTHER })).toMatchObject({ probability: 0.3 })
  })
})
