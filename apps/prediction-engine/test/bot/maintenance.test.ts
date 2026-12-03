import { planId } from "@mb/prediction-core/db"
import { beforeEach, describe, expect, it } from "vitest"
import { announceRestingFills, cancelStaleOrders, checkPlanExits, dueExits, maintain, reconcilePositions } from "../../src/bot/maintenance"
import { saveOrders } from "../../src/bot/orders"
import { fakeBroker, type FakeBroker } from "../helpers/broker"
import { eventsOf, makeWorld, type World } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { alpacaOrder, DAY, OTHER, plan, TICKER } from "../helpers/factories"

const db = useTestDb()
let w: World
let broker: FakeBroker

beforeEach(async () => {
  broker = fakeBroker()
  w = await makeWorld(db.col, { broker })
  await w.market(TICKER, { bid: 0.45, ask: 0.47 })
  await w.market(OTHER, { bid: 0.51, ask: 0.53 })
})

describe("cancelStaleOrders", () => {
  it("cancels the bot's orders on closed markets and old entries without an expiry; leaves the rest", async () => {
    const resting = (id: string, over: Parameters<typeof alpacaOrder>[0] = {}) => alpacaOrder({ id, client_order_id: `pmb-agent-${id}`, status: "accepted", filled_qty: "0", filled_avg_price: null, filled_at: null, time_in_force: "gtc", ...over })
    const old = new Date(Date.now() - 2 * DAY).toISOString()
    const orders = [resting("closed", { symbol: OTHER }), resting("old", { created_at: old }), resting("fresh"), resting("gtd-old", { created_at: old, expires_at: new Date(Date.now() + DAY).toISOString() }), resting("theirs", { client_order_id: "manual-1", created_at: old })]
    broker.orders.push(...orders)
    await saveOrders(db.col, orders)
    w.universe.update(OTHER, { status: "closed" })
    const notes = await cancelStaleOrders(w.ctx)
    expect(notes).toEqual(["canceled buy " + OTHER + " (its market closed)", "canceled buy " + TICKER + " (a day old without an expiry)"])
    expect(broker.orders.map((o) => [o.id, o.status])).toEqual([
      ["closed", "canceled"],
      ["old", "canceled"],
      ["fresh", "accepted"],
      ["gtd-old", "accepted"],
      ["theirs", "accepted"],
    ])
  })
})

describe("reconcilePositions", () => {
  it("adopts what the bot's own order bought, reports what it didn't (once a day), drops plans whose position is gone", async () => {
    const d = await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "agent", conviction: 5, thesis: "Injury news.", model: "agent" })
    await db.col.plans.deleteMany({})
    broker.setPosition("KXSTRANGER-26DEC07-X", "yes", 5, 0.3)
    await db.col.plans.insertOne(plan(OTHER, "no", { updated_at: new Date(Date.now() - 20 * 60_000) }))
    const positions = await broker.client.getPositions()
    const notes = await reconcilePositions(w.ctx, positions)
    expect(notes).toEqual([`adopted ${TICKER} yes: the bot's own order, no plan on record`, "unknown position KXSTRANGER-26DEC07-X: reported, left alone", `dropped the plan for ${OTHER} no: no position at Alpaca`])
    expect(await db.col.plans.findOne({ _id: planId(TICKER, "yes") })).toMatchObject({ book: "agent", decision_id: d._id, entry_probability: 0.6, entry_price: 0.47, thesis: "Injury news." })
    expect(w.alerts.filter((a) => a.level === "warning")).toEqual([expect.objectContaining({ title: "A position the bot doesn't know: KXSTRANGER-26DEC07-X" })])
    await reconcilePositions(w.ctx, positions)
    expect(w.alerts.filter((a) => a.level === "warning")).toHaveLength(1)
    expect(broker.holdings.has("KXSTRANGER-26DEC07-X")).toBe(true)
  })

  it("keeps a plan within its grace, or while its resting order works", async () => {
    await db.col.plans.insertOne(plan(TICKER, "yes"))
    await db.col.plans.insertOne(plan(OTHER, "yes", { updated_at: new Date(Date.now() - 20 * 60_000) }))
    const o = alpacaOrder({ id: "r", symbol: OTHER, status: "accepted", filled_qty: "0" })
    await saveOrders(db.col, [o])
    expect(await reconcilePositions(w.ctx, [])).toEqual([])
    expect(await db.col.plans.countDocuments()).toBe(2)
  })
})

describe("plan exits", () => {
  it("finds the plans whose take-profit or stop the outcome's bid reached", () => {
    const quotes: Record<string, { yes_bid: number | null; yes_ask: number | null }> = { [TICKER]: { yes_bid: 0.7, yes_ask: 0.72 }, [OTHER]: { yes_bid: 0.6, yes_ask: 0.62 } }
    const due = dueExits([plan(TICKER, "yes", { take_profit: 0.7 }), plan(OTHER, "no", { stop: 0.4 }), plan("KXNONE-1-X", "yes", { stop: 0.1 })], (s) => quotes[s] ?? null)
    expect(due.map((x) => x.reason)).toEqual(["take-profit 70¢ reached (bid 70¢)", "stop 40¢ hit (bid 38¢)"])
  })

  it("sells a plan at its take-profit on the watch set's quote, and waits before retrying a failed exit", async () => {
    await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.62, decider: "agent", conviction: 5, thesis: "x", takeProfit: 0.6 })
    w.move(TICKER, 0.61, 0.62)
    expect(await checkPlanExits(w.ctx, w.exec)).toEqual([expect.stringMatching(/^KXNFLGAME-26DEC07DALSEA-SEA yes: take-profit 60¢ reached \(bid 61¢\): executed/)])
    expect(broker.holdings.size).toBe(0)
    // A stop with no buyer at Alpaca: failed, then left alone for a while.
    await db.col.plans.insertOne(plan(OTHER, "yes", { stop: 0.55 }))
    broker.setPosition(OTHER, "yes", 10, 0.6)
    broker.setQuote(OTHER, null, 0.53)
    expect(await checkPlanExits(w.ctx, w.exec)).toEqual([expect.stringContaining("rejected (no Yes buyer on Alpaca)")])
    expect(await checkPlanExits(w.ctx, w.exec)).toEqual([])
  })
})

describe("resting fills and the whole pass", () => {
  it("announces a resting entry's fill once, with its plan's price", async () => {
    await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.62, maxPrice: 0.44, decider: "agent", conviction: 6, thesis: "x", tif: "gtd" })
    w.move(TICKER, 0.43, 0.44)
    broker.cross()
    const since = new Date(Date.now() - 60_000)
    const notes = await maintain(w.ctx, await broker.client.getPositions(), { lastReconcile: 0, lastFillCheck: since })
    expect(notes).toEqual([])
    expect(eventsOf(w.events, "order.filled")).toEqual([expect.objectContaining({ symbol: TICKER, price: 0.44 })])
    expect(eventsOf(w.events, "position.opened")).toEqual([expect.objectContaining({ symbol: TICKER, price: 0.44, decider: "agent" })])
    expect(await announceRestingFills(w.ctx, since)).toBe(0)
  })

  it("runs without the broker: settlement only", async () => {
    const none = await makeWorld(db.col, { broker: null })
    expect(await maintain(none.ctx, null, { lastReconcile: 0, lastFillCheck: null })).toEqual([])
  })
})
