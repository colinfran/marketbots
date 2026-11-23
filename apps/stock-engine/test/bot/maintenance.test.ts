import { settle, useFakeClock } from "@mb/engine-kit/testing/timers"
import type { EngineEvent } from "@mb/stock-core/events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Alpaca } from "../../src/alpaca/client"
import type { EngineContext } from "../../src/bot/context"
import { conformLongTerm, enforceOvernightRules as overnight, ensureProtection as protect, maintain as upkeep, recordDailyStats as dailyStats, trailedStop, trailStops } from "../../src/bot/maintenance"
import type { Session } from "../../src/bot/session"
import type { EventBus } from "../../src/bus/event-bus"
import { fakeBroker, type FakeBroker } from "../helpers/broker"
import { makeCtx, type SentAlert } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { afterOpen, alpacaOrder, beforeClose, CLOSE, closedSession, fill, planDoc, session } from "../helpers/factories"

const NOW = afterOpen(90) // 11:00 ET
const testDb = useTestDb()
let broker: FakeBroker
let alpaca: Alpaca
let ctx: EngineContext
let bus: EventBus
let alerts: SentAlert[]
let events: EngineEvent[]

beforeEach(async () => {
  useFakeClock(NOW)
  broker = fakeBroker()
  alpaca = broker.client
  ;({ ctx, bus, alerts, events } = await makeCtx(testDb.col, broker))
})

afterEach(async () => {
  vi.useRealTimers()
  await bus.stop()
})

const ensureProtection = () => protect(ctx)
const enforceOvernightRules = () => overnight(ctx)
const recordDailyStats = (day?: string) => dailyStats(ctx, day)
const maintain = (s: Session, now: Date) => upkeep(ctx, s, { now })
const db = async () => testDb.col
const plan = async (symbol: string) => (await db()).plans.findOne({ _id: symbol })
const addPlan = async (symbol: string, overrides: Parameters<typeof planDoc>[1] = {}) => (await db()).plans.insertOne(planDoc(symbol, overrides))
const addExits = (symbol: string, qty: number) =>
  broker.addOrder(alpacaOrder({ symbol, side: "sell", type: "limit", order_class: "oco", qty: String(qty), status: "new", legs: [alpacaOrder({ symbol, side: "sell", type: "stop", qty: String(qty), status: "held" })] }))

describe("ensureProtection", () => {
  it("adds OCO exits at the plan's levels to an unprotected position", async () => {
    broker.setPosition("AAPL", 10, 100)
    await addPlan("AAPL", { stop_loss: 95, take_profit: 110, decision_id: "dec-7", thesis: "Original thesis" })
    const notes = await ensureProtection()
    expect(notes).toEqual(["protected AAPL: stop 95, target 110"])
    expect(broker.submitted).toEqual([expect.objectContaining({ symbol: "AAPL", qty: "10", order_class: "oco", take_profit: { limit_price: "110.00" }, stop_loss: { stop_price: "95.00" } })])
    expect(await plan("AAPL")).toMatchObject({ stop_loss: 95, take_profit: 110, thesis: "Original thesis", updated_at: NOW })
    const orders = await (await db()).orders.find().toArray()
    expect(orders.every((o) => o.decision_id === "dec-7")).toBe(true)
  })

  it("adopts a position with no plan using default exits", async () => {
    broker.setPosition("MSFT", 3, 400)
    expect(await ensureProtection()).toEqual(["protected MSFT: stop 392, target 416"])
    expect(await plan("MSFT")).toEqual({
      _id: "MSFT",
      decision_id: null,
      stop_loss: 392,
      take_profit: 416,
      horizon: "overnight",
      setup: "other",
      thesis: "Adopted position with no plan on record.",
      invalidation: "Stop-loss hit.",
      opened_at: NOW,
      updated_at: NOW,
    })
  })

  it("repairs a plan target the price has already passed", async () => {
    broker.setPosition("AAPL", 10, 100)
    await addPlan("AAPL", { stop_loss: 95, take_profit: 99 })
    await ensureProtection()
    expect(await plan("AAPL")).toMatchObject({ stop_loss: 95, take_profit: 110 })
  })

  it.each([
    ["through", 101],
    ["just under", 99.9], // within 0.15%: too close to place, and a repaired stop would be lower
  ])("sells instead of lowering the stop when the price is %s it", async (_label, stop) => {
    broker.setPosition("AAPL", 10, 100)
    await addPlan("AAPL", { stop_loss: stop })
    const notes = await settle(ensureProtection())
    const note = `flattened AAPL (price 100 reached its ${stop} stop with no exit orders)`
    expect(notes).toEqual([note])
    expect(broker.holdings.has("AAPL")).toBe(false)
    expect(broker.submitted).toEqual([expect.objectContaining({ symbol: "AAPL", qty: "10", side: "sell", type: "market" })])
    expect(await plan("AAPL")).toBeNull()
    expect(alerts).toContainEqual({ level: "warning", title: "AAPL sold: its stop was hit while unprotected", message: note, path: "/markets/AAPL" })
    expect(events.find((e) => e.type === "protection.triggered")).toMatchObject({ instrument: "AAPL", data: { kind: "unprotected_stop" } })
  })

  it("leaves protected, short and fractional positions alone", async () => {
    broker.setPosition("AAPL", 10, 100)
    addExits("AAPL", 10)
    broker.setPosition("SHRT", 5, 50, { side: "short" })
    broker.setPosition("FRAC", 0.4, 300)
    expect(await ensureProtection()).toEqual([])
    expect(broker.submitted).toEqual([])
  })

  it("protects only the shares that are available", async () => {
    broker.setPosition("AAPL", 10, 100, { qtyAvailable: 7.6 })
    await ensureProtection()
    expect(broker.submitted[0].qty).toBe("7")
  })

  it("protects a plan with a stop and no target (the trend core's) with a plain stop: it rides its trend", async () => {
    broker.setPosition("NVDA", 5, 200)
    await addPlan("NVDA", { book: "core", stop_loss: 190, take_profit: null, horizon: "multi_day" })
    expect(await ensureProtection()).toEqual(["protected NVDA: stop 190, no target"])
    expect(broker.submitted).toEqual([expect.objectContaining({ symbol: "NVDA", qty: "5", side: "sell", type: "stop", time_in_force: "gtc", stop_price: "190.00" })])
    expect(await plan("NVDA")).toMatchObject({ stop_loss: 190, take_profit: null })
  })

  it("protects a long-term leader at its trailing stop as it stands, with no target, past the trading book's 15% cap", async () => {
    broker.setPosition("RVMD", 2, 175)
    await addPlan("RVMD", { book: "long_term", stop_loss: 136.06, take_profit: null, trail_pct: 20, horizon: "multi_day" })
    expect(await ensureProtection()).toEqual(["protected RVMD: stop 136.06, no target"])
    expect(broker.submitted).toEqual([expect.objectContaining({ symbol: "RVMD", qty: "2", type: "stop", stop_price: "136.06" })])
    expect(await plan("RVMD")).toMatchObject({ stop_loss: 136.06, take_profit: null })
  })

  it("skips a position Alpaca can't trade (a merger in progress), with one warning a day instead of a failed order", async () => {
    broker.setPosition("BIPC", 57, 42.82)
    await addPlan("BIPC", { stop_loss: 42.33, take_profit: 43.5 })
    broker.assets.set("BIPC", { status: "inactive", tradable: false })
    const note = "BIPC is inactive at Alpaca: no exit orders possible"
    expect(await ensureProtection()).toEqual([note])
    expect(await ensureProtection()).toEqual([note])
    expect(broker.submitted).toEqual([])
    expect(alerts).toEqual([
      {
        level: "warning",
        title: "BIPC can't be traded at Alpaca",
        message:
          "Alpaca lists BIPC as inactive, so it can get no exit orders and can't be sold. This is usually a corporate action (a merger or a ticker change), and the shares should convert by themselves. The bot will protect them once they trade again.",
        fields: { Shares: 57, "Last price": 42.82 },
        path: "/markets/BIPC",
      },
    ])
    expect(await plan("BIPC")).toMatchObject({ stop_loss: 42.33, take_profit: 43.5 })

    // The next market day it warns again; once it trades again it is protected as usual.
    vi.setSystemTime(new Date(NOW.getTime() + 86_400_000))
    await ensureProtection()
    expect(alerts.filter((a) => a.title === "BIPC can't be traded at Alpaca")).toHaveLength(2)
    broker.assets.delete("BIPC")
    expect(await ensureProtection()).toEqual(["protected BIPC: stop 42.33, target 43.5"])
  })

  it("does not sell a position Alpaca can't trade, even through its stop", async () => {
    broker.setPosition("HALT", 10, 100)
    await addPlan("HALT", { stop_loss: 101 })
    broker.assets.set("HALT", { status: "active", tradable: false })
    expect(await ensureProtection()).toEqual(["HALT is not tradable at Alpaca: no exit orders possible"])
    expect(broker.submitted).toEqual([])
    expect(broker.holdings.has("HALT")).toBe(true)
  })

  it("protects as usual when the asset lookup fails", async () => {
    broker.setPosition("GONE", 10, 100)
    broker.assets.set("GONE", null)
    expect(await ensureProtection()).toEqual(["protected GONE: stop 98, target 104"])
  })

  it("reports and alerts when protection fails", async () => {
    broker.setPosition("AAPL", 10, 100)
    broker.setPosition("MSFT", 2, 400)
    broker.submitErrors.push(new Error("insufficient qty"))
    const notes = await ensureProtection()
    expect(notes).toEqual(["could not protect AAPL: insufficient qty", "protected MSFT: stop 392, target 416"])
    expect(alerts).toContainEqual({
      level: "error",
      title: "AAPL has no stop-loss",
      message: "Placing protective exit orders failed: insufficient qty",
      fields: { Shares: 10, Stop: 98, Target: 104 },
      path: "/markets/AAPL",
    })
    expect(await plan("AAPL")).toBeNull()
  })
})

describe("enforceOvernightRules", () => {
  it("sells only intraday positions, after canceling their exits", async () => {
    broker.setPosition("AAPL", 10, 100)
    addExits("AAPL", 10)
    await addPlan("AAPL", { horizon: "intraday" })
    broker.setPosition("MSFT", 2, 400)
    await addPlan("MSFT", { horizon: "overnight" })
    broker.setPosition("NOPLAN", 1, 50)

    expect(await settle(enforceOvernightRules())).toEqual(["flattened AAPL"])
    expect([...broker.holdings.keys()]).toEqual(["MSFT", "NOPLAN"])
    expect(broker.submitted).toEqual([
      { symbol: "AAPL", qty: "10", side: "sell", type: "market", time_in_force: "day", client_order_id: expect.stringMatching(/^smb-flat-/) },
    ])
    expect(await plan("AAPL")).toBeNull()
    expect(await plan("MSFT")).not.toBeNull()
  })

  it("keeps going after a failure and alerts about it", async () => {
    broker.setPosition("AAPL", 10, 100)
    addExits("AAPL", 10)
    broker.stuckCancels.add("AAPL")
    broker.setPosition("AMD", 4, 150)
    await addPlan("AAPL")
    await addPlan("AMD")

    const notes = await settle(enforceOvernightRules())
    expect(notes).toEqual(["failed to flatten AAPL: Timed out cancelling open orders for AAPL", "flattened AMD"])
    expect(alerts).toContainEqual({ level: "error", title: "Failed to sell AAPL", message: "Timed out cancelling open orders for AAPL", path: "/markets/AAPL" })
    expect(await plan("AAPL")).not.toBeNull()
  })

  it("ignores intraday plans for positions that are gone", async () => {
    await addPlan("GONE")
    expect(await settle(enforceOvernightRules())).toEqual([])
  })

  it("keeps every swing position overnight, however much of the account is invested", async () => {
    // 66% of equity held: the old 50% cap would have sold LOSER.
    broker.setPosition("WIN", 30, 105, { avg: 100 })
    broker.setPosition("LOSER", 25, 98, { avg: 100 })
    broker.setPosition("FLAT", 10, 101, { avg: 100 })
    for (const s of ["WIN", "LOSER", "FLAT"]) await addPlan(s, { horizon: "overnight" })
    expect(await settle(enforceOvernightRules())).toEqual([])
    expect([...broker.holdings.keys()]).toEqual(["WIN", "LOSER", "FLAT"])
  })

  it("keeps a trend-core holding overnight like any swing position", async () => {
    broker.setPosition("SPY", 12, 500)
    await addPlan("SPY", { book: "core", horizon: "multi_day" })
    broker.setPosition("SWING", 20, 100)
    await addPlan("SWING", { horizon: "multi_day" })
    expect(await settle(enforceOvernightRules())).toEqual([])
    expect([...broker.holdings.keys()]).toEqual(["SPY", "SWING"])
  })

  it("sells intraday positions and keeps the swing ones", async () => {
    broker.setPosition("DAY", 60, 100) // 6,000, would break the cap on its own
    await addPlan("DAY", { horizon: "intraday" })
    broker.setPosition("SWING", 20, 100) // 2,000
    await addPlan("SWING", { horizon: "multi_day" })

    expect(await settle(enforceOvernightRules())).toEqual(["flattened DAY"])
    expect([...broker.holdings.keys()]).toEqual(["SWING"])
  })
})

describe("trailing stops", () => {
  it("starts trailing once a position is up by its stop distance, at that distance, in steps of at least 0.5%", () => {
    const plan = { stop_loss: 95, trail_usd: 5 }
    expect(trailedStop(plan, 100, 104.99)).toBeNull()
    expect(trailedStop(plan, 100, 106)).toEqual({ stop: 101, trail: 5 })
    // Plans from before trail_usd: the entry's distance to a stop still below it.
    expect(trailedStop({ stop_loss: 90 }, 100, 112)).toEqual({ stop: 102, trail: 10 })
    expect(trailedStop({ stop_loss: 101 }, 100, 120)).toBeNull()
    // Only moves up, by at least 0.5% of the price.
    expect(trailedStop({ stop_loss: 101, trail_usd: 5 }, 100, 106.3)).toBeNull()
    expect(trailedStop({ stop_loss: 101, trail_usd: 5 }, 100, 106.6)).toEqual({ stop: 101.6, trail: 5 })
    // A long-term leader's stop trails 20% below the price from the start.
    expect(trailedStop({ stop_loss: 80, trail_pct: 20 }, 100, 110)).toEqual({ stop: 88, trail: 22 })
    expect(trailedStop({ stop_loss: 88, trail_pct: 20 }, 100, 110.2)).toBeNull()
  })

  it("replaces a winner's exits with the higher stop and the same target, and records it on the plan", async () => {
    broker.setPosition("AAPL", 10, 106, { avg: 100 })
    addExits("AAPL", 10)
    await addPlan("AAPL", { stop_loss: 95, take_profit: 120, trail_usd: 5, decision_id: "dec-1" })
    broker.setPosition("LAG", 10, 103, { avg: 100 })
    await addPlan("LAG", { stop_loss: 95, take_profit: 120, trail_usd: 5 })
    const notes = await settle(trailStops(ctx, await alpaca.getPositions()))
    expect(notes).toEqual(["trailed AAPL: stop 95 → 101"])
    expect(broker.submitted).toEqual([expect.objectContaining({ symbol: "AAPL", qty: "10", order_class: "oco", take_profit: { limit_price: "120.00" }, stop_loss: { stop_price: "101.00" } })])
    expect(await plan("AAPL")).toMatchObject({ stop_loss: 101, take_profit: 120, trail_usd: 5 })
  })

  it("clears a long-term plan's target, replacing its exits with a plain stop at the plan's stop", async () => {
    // VLO on 2026-11-16: adjust_exits left an OCO with the trading book's default 2R target on a long-term leader.
    broker.setPosition("VLO", 1, 338.49, { avg: 352.24 })
    addExits("VLO", 1)
    await addPlan("VLO", { book: "long_term", stop_loss: 304.31, take_profit: 463.53, trail_pct: 20, horizon: "multi_day", decision_id: "dec-vlo" })
    broker.setPosition("PSX", 2, 230, { avg: 248.78 })
    await addPlan("PSX", { book: "long_term", stop_loss: 212.58, take_profit: null, trail_pct: 20, horizon: "multi_day" })
    expect(await settle(conformLongTerm(ctx, await alpaca.getPositions()))).toEqual(["long-term VLO: target 463.53 removed, stop 304.31"])
    expect(broker.submitted).toEqual([expect.objectContaining({ symbol: "VLO", qty: "1", type: "stop", stop_price: "304.31" })])
    expect(broker.openOrders("VLO").map((o) => [o.type, o.stop_price])).toEqual([["stop", "304.31"]])
    expect(await plan("VLO")).toMatchObject({ stop_loss: 304.31, take_profit: null, trail_pct: 20 })
    // Once clear, nothing more to do.
    expect(await settle(conformLongTerm(ctx, await alpaca.getPositions()))).toEqual([])
  })

  it("trails a stop-only plan with a plain stop", async () => {
    broker.setPosition("NVDA", 5, 230, { avg: 200 })
    await addPlan("NVDA", { book: "core", stop_loss: 190, take_profit: null, horizon: "multi_day" })
    expect(await settle(trailStops(ctx, await alpaca.getPositions()))).toEqual(["trailed NVDA: stop 190 → 220"])
    expect(broker.submitted).toEqual([expect.objectContaining({ symbol: "NVDA", type: "stop", stop_price: "220.00" })])
    expect(await plan("NVDA")).toMatchObject({ stop_loss: 220, take_profit: null, trail_usd: 10 })
  })
})

describe("maintain", () => {
  it("syncs orders even when the market is closed", async () => {
    broker.addOrder(alpacaOrder({ id: "filled-stop", created_at: new Date(NOW.getTime() - 3_600_000).toISOString(), status: "filled" }))
    expect(await maintain(closedSession(), NOW)).toEqual([])
    expect(await (await db()).orders.findOne({ _id: "filled-stop" })).not.toBeNull()
    expect(alpaca.getAccount).not.toHaveBeenCalled()
  })

  it("does no trading upkeep outside the session", async () => {
    broker.setPosition("AAPL", 10, 100)
    expect(await maintain(session(), afterOpen(-30))).toEqual([])
    expect(await maintain(session(), new Date(CLOSE.getTime() + 60_000))).toEqual([])
    expect(broker.submitted).toEqual([])
  })

  it("liquidates everything when the daily loss limit trips", async () => {
    broker.setPosition("AAPL", 10, 100)
    broker.setPosition("MSFT", 2, 400)
    broker.lastEquity = 10_500 // -4.76% today
    await addPlan("AAPL")
    await addPlan("MSFT")

    const notes = await settle(maintain(session(), NOW))
    expect(broker.holdings.size).toBe(0)
    expect(await (await db()).plans.countDocuments()).toBe(0)
    expect(notes).toEqual([
      "DAILY LOSS LIMIT: day P&L -4.76% breached -4%; liquidated everything",
      "flattened AAPL (daily loss limit)",
      "flattened MSFT (daily loss limit)",
    ])
    expect(alerts).toContainEqual({
      level: "critical",
      title: "Daily loss limit: liquidated all positions",
      message: "Day P&L hit -4.76% (limit -4%). Every position was sold and buying is blocked for the rest of the day.",
      fields: { Equity: "$10,000.00", "Day P&L": "-$500.00", Positions: 2 },
      path: "/journal/2026-10-26",
    })
    // Only the two liquidating sells: nothing is re-protected after a liquidation.
    expect(broker.submitted.map((o) => [o.symbol, o.side, o.type])).toEqual([
      ["AAPL", "sell", "market"],
      ["MSFT", "sell", "market"],
    ])
  })

  it("liquidates a former core holding too", async () => {
    broker.setPosition("AAPL", 10, 100)
    broker.setPosition("SPY", 4, 500)
    broker.lastEquity = 10_500
    await addPlan("AAPL")
    await addPlan("SPY", { book: "core", horizon: "multi_day", stop_loss: 425, take_profit: null })
    broker.addOrder(alpacaOrder({ symbol: "SPY", side: "sell", type: "stop", qty: "4", stop_price: "425", status: "new" }))

    const notes = await settle(maintain(session(), NOW))
    expect(broker.holdings.size).toBe(0)
    expect(notes).toEqual(["DAILY LOSS LIMIT: day P&L -4.76% breached -4%; liquidated everything", "flattened AAPL (daily loss limit)", "flattened SPY (daily loss limit)"])
    expect(alerts).toContainEqual(expect.objectContaining({ title: "Daily loss limit: liquidated all positions", fields: expect.objectContaining({ Positions: 2 }) }))
  })

  it("doesn't liquidate when there's nothing to sell", async () => {
    broker.lastEquity = 10_500
    broker.cash = 10_000
    await maintain(session(), NOW)
    expect(broker.submitted).toEqual([])
  })

  it("stays calm just above the flatten limit", async () => {
    broker.setPosition("AAPL", 10, 100)
    broker.lastEquity = 10_400 // -3.85%
    await maintain(session(), NOW)
    expect(broker.submitted.filter((o) => o.type === "market")).toEqual([])
  })

  it("protects positions that lack exits", async () => {
    broker.setPosition("AAPL", 10, 100)
    expect(await maintain(session(), NOW)).toEqual(["protected AAPL: stop 98, target 104"])
  })

  it("sells intraday positions in the last 7 minutes: the overnight rules end the day", async () => {
    const now = beforeClose(6)
    vi.setSystemTime(now)
    broker.setPosition("AAPL", 10, 100)
    await addPlan("AAPL", { horizon: "intraday" })
    broker.setPosition("MSFT", 2, 400)
    await addPlan("MSFT", { horizon: "overnight" })
    addExits("MSFT", 2)

    const notes = await settle(maintain(session(), now))
    expect(notes).toEqual(["flattened AAPL"])
    expect(broker.holdings.has("AAPL")).toBe(false)
    expect(alerts).toContainEqual({ level: "info", title: "Overnight rules: sold the day's intraday positions", message: "flattened AAPL", path: "/journal/2026-10-26" })
  })

  it("doesn't apply them before the last 7 minutes, or alert when there's nothing to sell", async () => {
    broker.setPosition("AAPL", 10, 100)
    addExits("AAPL", 10)
    await addPlan("AAPL", { horizon: "intraday" })
    await settle(maintain(session(), beforeClose(8)))
    expect(broker.holdings.has("AAPL")).toBe(true)

    broker.holdings.clear()
    await settle(maintain(session(), beforeClose(5)))
    expect(alerts).toEqual([])
  })

  it("forgets plans of closed positions after a 10-minute grace period", async () => {
    broker.setPosition("HELD", 1, 50)
    addExits("HELD", 1)
    await addPlan("HELD", { updated_at: new Date(NOW.getTime() - 60 * 60_000) })
    await addPlan("STOPPED", { updated_at: new Date(NOW.getTime() - 11 * 60_000) })
    await addPlan("PENDING", { updated_at: new Date(NOW.getTime() - 5 * 60_000) })
    await maintain(session(), NOW)
    const left = (await (await db()).plans.find().toArray()).map((p) => p._id).sort()
    expect(left).toEqual(["HELD", "PENDING"])
  })
})

describe("recordDailyStats", () => {
  const seedFills = async () =>
    (await db()).orders.insertMany([
      fill("AAPL", "buy", 10, 100, "2026-10-23T14:00:00Z"), // bought on Friday
      fill("AAPL", "sell", 10, 105, "2026-10-26T14:30:00Z"), // +50 today
      fill("MSFT", "buy", 2, 400, "2026-10-26T15:00:00Z"),
      fill("MSFT", "sell", 2, 390, "2026-10-26T16:00:00Z"), // −20 today
      fill("NVDA", "buy", 4, 50, "2026-10-26T17:00:00Z"),
      fill("NVDA", "sell", 4, 52.5, "2026-10-26T18:00:00Z"), // +10 today
      fill("OLD", "sell", 1, 10, "2026-10-26T18:30:00Z"), // no recorded buy
      fill("TSLA", "buy", 1, 250, "2026-10-27T14:00:00Z"), // tomorrow
    ])

  it("records the day's equity, P&L and trade results", async () => {
    broker.cash = 10_100
    broker.lastEquity = 10_000
    await seedFills()
    await recordDailyStats("2026-10-26")
    expect(await (await db()).dailyStats.findOne({ _id: "2026-10-26" })).toEqual({
      _id: "2026-10-26",
      trading_day: "2026-10-26",
      start_equity: 10_000,
      end_equity: 10_100,
      pnl: 100,
      pnl_pct: 1,
      total_return_pct: 1,
      orders_filled: 6,
      buys: 2,
      sells: 4,
      realized_pnl: 40,
      wins: 2,
      losses: 1,
      best: { symbol: "AAPL", pnl: 50 },
      worst: { symbol: "MSFT", pnl: -20 },
      spy_pct: null,
      updated_at: NOW,
    })
    expect(events.find((e) => e.type === "daily.stats")).toMatchObject({ data: { day: "2026-10-26", pnl: 100, pnl_pct: 1, spy_pct: null } })
  })

  it("records SPY's move that day as the benchmark", async () => {
    const bar = (t: string, c: number) => ({ t, o: c, h: c, l: c, c, v: 1, vw: c, n: 1 })
    broker.snapshots.set("SPY", { dailyBar: bar("2026-10-26T04:00:00Z", 584.35), prevDailyBar: bar("2026-10-23T04:00:00Z", 580) })
    await recordDailyStats("2026-10-26")
    expect(await (await db()).dailyStats.findOne({ _id: "2026-10-26" })).toMatchObject({ spy_pct: 0.75 })

    // A bar from another day isn't that day's move.
    await recordDailyStats("2026-10-27")
    expect(await (await db()).dailyStats.findOne({ _id: "2026-10-27" })).toMatchObject({ spy_pct: null })
  })

  it("still records the day when the SPY snapshot fails", async () => {
    vi.mocked(alpaca.getSnapshots).mockRejectedValue(new Error("data API down"))
    await recordDailyStats("2026-10-26")
    expect(await (await db()).dailyStats.findOne({ _id: "2026-10-26" })).toMatchObject({ spy_pct: null })
  })

  it("defaults to today and overwrites the record when run again", async () => {
    broker.cash = 10_000
    await recordDailyStats()
    broker.cash = 10_250
    broker.lastEquity = 10_000
    await recordDailyStats()
    const all = await (await db()).dailyStats.find().toArray()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ _id: "2026-10-26", end_equity: 10_250, pnl: 250, pnl_pct: 2.5, total_return_pct: 2.5 })
  })

  it("handles a day without closed trades", async () => {
    broker.cash = 9_900
    broker.lastEquity = 0 // unknown: treated as a flat start
    await recordDailyStats("2026-10-26")
    expect(await (await db()).dailyStats.findOne({ _id: "2026-10-26" })).toMatchObject({
      start_equity: 9_900,
      pnl: 0,
      pnl_pct: 0,
      total_return_pct: -1,
      orders_filled: 0,
      realized_pnl: 0,
      wins: 0,
      losses: 0,
      best: null,
      worst: null,
    })
  })
})
