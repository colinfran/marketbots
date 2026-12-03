import { planId } from "@mb/prediction-core/db"
import { beforeEach, describe, expect, it } from "vitest"
import { AlpacaError } from "../../src/alpaca/client"
import { Execution } from "../../src/bot/execute"
import { loadFills } from "../../src/bot/orders"
import { handleTradeUpdate } from "../../src/bot/trade-updates"
import { dayStartKey } from "../../src/bot/risk"
import { fakeBroker, type FakeBroker } from "../helpers/broker"
import { eventsOf, makeWorld, type World } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { alpacaOrder, HOUR, OTHER, TICKER } from "../helpers/factories"

const db = useTestDb()
let w: World
let broker: FakeBroker

beforeEach(async () => {
  broker = fakeBroker()
  w = await makeWorld(db.col, { broker })
  // Both markets of the game: Alpaca's listing is read per event and kept for a while.
  await w.market(TICKER, { bid: 0.45, ask: 0.47 })
  await w.market(OTHER, { bid: 0.51, ask: 0.53 })
})

/** A core entry on Yes at 60% (an 11¢ edge after the fee at 47¢). */
const coreBuy = (over: Partial<Parameters<World["exec"]["enter"]>[0]> = {}) =>
  w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "Books 60%.", evidence: ["DraftKings -150"], ...over })

const failedCheck = (d: { checks: { name: string; ok: boolean }[] }) => d.checks.find((c) => !c.ok)?.name

describe("Alpaca's hours", () => {
  it("sends no order while the stock market is closed, unless the setting is off", async () => {
    broker.clockOpen = false
    const d = await coreBuy()
    expect(d).toMatchObject({ status: "rejected" })
    expect(failedCheck(d)).toBe("Alpaca's hours")
    expect(d.reason).toMatch(/only while the US stock market is open/)
    expect(broker.submitted).toHaveLength(0)
    w.settings.current.risk.alpaca_hours_only = false
    // The clock was read a moment ago; the setting is read every time.
    expect((await coreBuy()).status).toBe("executed")
  })

  it("holds a sale for the open", async () => {
    expect((await coreBuy()).status).toBe("executed")
    broker.clockOpen = false
    // A new execution path: the clock is read at most once a minute.
    const d = await new Execution(w.ctx, { immediateWaitMs: 0 }).exit({ symbol: TICKER, outcome: "yes", reason: "test", decider: "owner" })
    expect(d.status).toBe("rejected")
    expect(d.reason).toMatch(/the sale waits$/)
  })
})

describe("enter", () => {
  it("buys at Alpaca's ask (a day limit, cancelled if it rests), sized by half Kelly within the position cap, and records everything", async () => {
    const d = await coreBuy()
    expect(d).toMatchObject({ status: "executed", action: "buy", decider: "core", model: "sports", outcome: "yes", probability: 0.6, price: 0.47, trigger_kind: "core" })
    // Half Kelly is 10.8% of $10,000; the 10% position cap makes it $1,000 at 47¢ + 2¢ fee: 2,040 contracts.
    expect(d.qty).toBe(2_040)
    expect(d.checks.every((c) => c.ok)).toBe(true)
    expect(d.checks.map((c) => c.name)).toEqual([
      "engine",
      "kill switch",
      "breaker",
      "broker",
      "Alpaca's hours",
      "market",
      "close window",
      "in play",
      "price range",
      "spread",
      "listed on Alpaca",
      "Alpaca quote",
      "side",
      "edge",
      "no position",
      "cooldown",
      "daily loss",
      "orders today",
      "open positions",
      "core positions",
      "caps",
      "cash",
      "book depth",
      "size",
    ])
    expect(broker.submitted[0]).toMatchObject({ symbol: TICKER, side: "buy", type: "limit", limit_price: "0.47", time_in_force: "day", event_outcome: "yes", qty: "2040" })
    expect(broker.submitted[0]!.client_order_id).toMatch(/^pmb-core-[0-9a-f-]{36}$/)
    expect(broker.holdings.get(TICKER)).toMatchObject({ outcome: "yes", qty: 2_040, avg: 0.47 })

    const order = await db.col.orders.findOne({})
    expect(order).toMatchObject({ symbol: TICKER, outcome: "yes", side: "buy", role: "entry", decider: "core", decision_id: d._id, filled_qty: 2_040, filled_avg_price: 0.47, reject_reason: null })
    expect(await db.col.plans.findOne({ _id: planId(TICKER, "yes") })).toMatchObject({ book: "core", model: "sports", entry_probability: 0.6, probability: 0.6, entry_price: 0.47, decision_id: d._id })
    const f = await db.col.forecasts.findOne({})
    expect(f).toMatchObject({ symbol: TICKER, source: "sports", p_yes: 0.6, market_p_yes: 0.46, decision_id: d._id, result: null })
    expect(await db.col.decisions.countDocuments()).toBe(1)
    expect(eventsOf(w.events, "order.filled")).toEqual([expect.objectContaining({ symbol: TICKER, outcome: "yes", side: "buy", qty: 2_040, price: 0.47, partial: false })])
    expect(eventsOf(w.events, "position.opened")).toEqual([{ symbol: TICKER, outcome: "yes", qty: 2_040, price: 0.47, decider: "core" }])
    expect(w.alerts).toEqual([expect.objectContaining({ level: "success", title: expect.stringMatching(/^Bought 2040 Yes on ".*" at 47¢, sportsbook consensus 60%$/) })])
  })

  it("buys No at 1 − the Yes bid, and keeps forecasts about Yes", async () => {
    const d = await coreBuy({ outcome: "no", probability: 0.65 })
    expect(d).toMatchObject({ status: "executed", outcome: "no", price: 0.55, probability: 0.65 })
    expect(broker.submitted[0]).toMatchObject({ event_outcome: "no", limit_price: "0.55" })
    expect((await db.col.forecasts.findOne({}))!.p_yes).toBeCloseTo(0.35)
    expect(await db.col.plans.findOne({ _id: planId(TICKER, "no") })).toMatchObject({ outcome: "no", entry_probability: 0.65 })
  })

  it("books a No fill as No when Alpaca's trade stream reports it first, without the side", async () => {
    const submit = broker.submitOrder
    broker.submitOrder = async (req) => {
      const placed = await submit(req)
      // Alpaca's stream (2026-12-03): the fill arrives before the order comes back, and names no side.
      await handleTradeUpdate(w.ctx, { event: "fill", order: { ...placed, event_outcome: undefined } })
      return placed
    }
    expect(await coreBuy({ outcome: "no", probability: 0.65 })).toMatchObject({ status: "executed", outcome: "no" })
    expect(await db.col.orders.find().toArray()).toEqual([expect.objectContaining({ outcome: "no", side: "buy", decider: "core" })])
    expect(eventsOf(w.events, "order.filled")).toEqual([expect.objectContaining({ outcome: "no", side: "buy" })])
    expect(await loadFills(db.col, { symbol: TICKER, outcome: "no" })).toHaveLength(1)
  })

  it("rejects without the broker, and never calls one", async () => {
    const none = await makeWorld(db.col, { broker: null })
    await none.market(TICKER)
    const d = await none.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "x" })
    expect(d).toMatchObject({ status: "rejected", reason: "no Alpaca keys: the bot trades nothing" })
  })

  it("checks the engine, the kill switch and a breaker's pause first", async () => {
    w.state.state.status = "paused"
    expect(failedCheck(await coreBuy())).toBe("engine")
    w.state.state.status = "running"
    w.state.state.kill_switch.engaged = true
    expect(failedCheck(await coreBuy())).toBe("kill switch")
    w.state.state.kill_switch.engaged = false
    const paused = await makeWorld(db.col, { broker, hooks: { entriesPaused: () => "drawdown 21% from the peak" } })
    const d = await paused.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "agent", conviction: 7, thesis: "x" })
    expect(d).toMatchObject({ status: "rejected", reason: "drawdown 21% from the peak" })
    expect(broker.submitted).toHaveLength(0)
  })

  it("needs an open, tradable market far enough from its close", async () => {
    expect(await w.exec.enter({ symbol: "KXNOPE-26DEC01-X", outcome: "yes", probability: 0.9, decider: "core", thesis: "x" })).toMatchObject({ status: "rejected", reason: "not a market in the universe" })
    w.universe.update(TICKER, { tradable: false, reason: "spread 8¢ wider than 6¢" })
    expect(await coreBuy()).toMatchObject({ reason: "not tradable: spread 8¢ wider than 6¢" })
    w.universe.update(TICKER, { tradable: true, close_time: new Date(Date.now() + 10 * 60_000) })
    expect(await coreBuy()).toMatchObject({ reason: "closes in 10 min (entries need 15)" })
  })

  it("stays out of games already in play unless allowed", async () => {
    const inPlay = await makeWorld(db.col, { broker, hooks: { inPlay: () => true } })
    await inPlay.market(TICKER)
    const d = await inPlay.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "x" })
    expect(failedCheck(d)).toBe("in play")
    inPlay.settings.current.models.sports.in_play_entries = true
    expect(await inPlay.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "x" })).toMatchObject({ status: "executed" })
  })

  it("checks the price range and the spread on Kalshi's quote", async () => {
    w.move(TICKER, 0.96, 0.98)
    expect(await coreBuy({ probability: 0.99 })).toMatchObject({ reason: "Yes at 98¢, outside 4¢–96¢" })
    w.move(TICKER, 0.4, 0.5)
    expect(await coreBuy({ probability: 0.8 })).toMatchObject({ reason: "spread 10¢ wider than 6¢" })
  })

  it("needs Alpaca to list the market and to quote within the tolerance of Kalshi", async () => {
    broker.listed = new Set()
    expect(await coreBuy()).toMatchObject({ status: "rejected", reason: "Alpaca doesn't list this market as active" })
    const other = await makeWorld(db.col, { broker: fakeBroker() })
    await other.market(TICKER)
    other.broker!.setQuote(TICKER, 0.48, 0.5)
    const d = await other.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.7, decider: "core", model: "sports", thesis: "x" })
    expect(d).toMatchObject({ status: "rejected", reason: "Alpaca's 50¢ differs from Kalshi's 47¢ by more than 2¢" })
  })

  it("needs the edge after the fee: the core's minimum, the agent's against its own probability", async () => {
    // 52% − 47¢ − 2¢ = 3¢ < 4¢.
    expect(await coreBuy({ probability: 0.52 })).toMatchObject({ status: "rejected", reason: "edge +3¢ after the fee at 47¢ is below +4¢ (52%)" })
    // The agent needs 5¢: 53% gives 4¢.
    expect(await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.53, decider: "agent", conviction: 8, thesis: "x" })).toMatchObject({ status: "rejected", reason: expect.stringContaining("is below +5¢") })
  })

  it("never adds, holds both sides or stacks orders on one market", async () => {
    broker.setPosition(TICKER, "no", 100, 0.5)
    expect(await coreBuy()).toMatchObject({ reason: "already holds no on this market: the bot never adds or holds both sides" })
    broker.holdings.clear()
    broker.orders.push(alpacaOrder({ id: "resting", status: "accepted", filled_qty: "0", filled_avg_price: null, event_outcome: "no", side: "buy", time_in_force: "gtd" }))
    expect(failedCheck(await coreBuy())).toBe("no position")
  })

  it("waits out the re-entry cooldown after a sale", async () => {
    await db.col.orders.insertOne({
      _id: "sold",
      client_order_id: "pmb-core-x",
      symbol: TICKER,
      outcome: "yes",
      side: "sell",
      role: "exit",
      time_in_force: "day",
      qty: 10,
      filled_qty: 10,
      filled_avg_price: 0.5,
      limit_price: 0.5,
      status: "filled",
      created_at: new Date(),
      submitted_at: new Date(),
      filled_at: new Date(Date.now() - 10 * 60_000),
      canceled_at: null,
      expires_at: null,
      trading_day: "2026-12-03",
      decision_id: null,
      decider: "core",
      reject_reason: null,
      synced_at: new Date(),
    })
    expect(await coreBuy()).toMatchObject({ reason: "left this market less than 60 min ago" })
  })

  it("stops entries at the day's loss limit, measured from the day's starting equity", async () => {
    const { marketDay } = await import("@mb/prediction-core/time")
    await db.col.cache.insertOne({ _id: dayStartKey(marketDay()), data: { day: marketDay(), equity: 13_000 }, fetched_at: new Date(), expires_at: new Date(Date.now() + HOUR) })
    expect(await coreBuy()).toMatchObject({ reason: "the day's loss limit is hit (-23.08% ≤ −20%)" })
  })

  it("respects the open-position limits and the event's cap", async () => {
    w.settings.current.risk.max_open_positions = 1
    broker.setPosition("KXNFLGAME-26DEC07NYGPHI-PHI", "yes", 10, 0.5)
    expect(await coreBuy()).toMatchObject({ reason: "max open positions (1) reached" })
    w.settings.current.risk.max_open_positions = 60
    // The other side of the same game: a position in the event costing $2,000 fills its 20% cap.
    await w.market(OTHER)
    broker.setPosition(OTHER, "yes", 4_000, 0.5)
    expect(await coreBuy()).toMatchObject({ reason: "the event's cap (20% of equity) is used up" })
  })

  it("takes at most max_book_take_pct of what Kalshi's book shows at its price", async () => {
    w.kalshi.books.set(TICKER, { yes_bids: [{ price: 0.45, size: 500 }], yes_asks: [{ price: 0.47, size: 300 }, { price: 0.48, size: 9_000 }], at: new Date() })
    const d = await coreBuy()
    // Half of the 300 shown at 47¢: the 48¢ level isn't at or better than the limit.
    expect(d).toMatchObject({ status: "executed", qty: 150 })
    w.kalshi.books.set(OTHER, { yes_bids: [], yes_asks: [{ price: 0.53, size: 1 }], at: new Date() })
    expect(await w.exec.enter({ symbol: OTHER, outcome: "yes", probability: 0.66, decider: "core", model: "sports", thesis: "x" })).toMatchObject({ reason: "Kalshi's book shows 1 at or better than 53¢" })
  })

  it("sizes the agent's Kelly stake by its conviction, 0.75× to 1.25×", async () => {
    const high = await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.55, decider: "agent", conviction: 10, thesis: "x", episodeId: "ep1" })
    expect(high).toMatchObject({ status: "executed", qty: 1_500, agent_episode_id: "ep1", model: "agent", trigger_kind: "agent" })
    w.move(OTHER, 0.45, 0.47)
    const low = await w.exec.enter({ symbol: OTHER, outcome: "yes", probability: 0.55, decider: "agent", conviction: 1, thesis: "x" })
    // Equity is now $9,970 (the first position marked at its 45¢ bid): 0.75 × half Kelly of it.
    expect(low).toMatchObject({ status: "executed", qty: 897 })
  })

  it("refuses a size under the minimum order", async () => {
    w.settings.current.risk.min_order_usd = 1_000
    expect(await coreBuy()).toMatchObject({ status: "rejected", reason: "$958.80 is below the $1,000.00 minimum order" })
  })

  it("keeps Alpaca's refusal verbatim on the order and the decision", async () => {
    broker.submitErrors.push(new AlpacaError(403, "Alpaca POST /v2/orders failed (403): cannot open no while yes is held for this market", "cannot open no while yes is held for this market"))
    const d = await coreBuy()
    expect(d).toMatchObject({ status: "failed", reason: "Alpaca refused the order: cannot open no while yes is held for this market" })
    const order = await db.col.orders.findOne({})
    expect(order).toMatchObject({ status: "rejected", reject_reason: "cannot open no while yes is held for this market", decision_id: d._id, decider: "core", filled_qty: 0 })
    expect(order!._id).toBe(order!.client_order_id)
    expect(eventsOf(w.events, "order.rejected")).toEqual([expect.objectContaining({ reason: "cannot open no while yes is held for this market" })])
    expect(await db.col.plans.countDocuments()).toBe(0)
  })

  it("records an ioc that doesn't fill as failed, with nothing held", async () => {
    broker.fillMode = "rest"
    const d = await coreBuy()
    expect(d).toMatchObject({ status: "failed", reason: "nothing filled at 47¢ (canceled)" })
    expect(await db.col.plans.countDocuments()).toBe(0)
    expect(await db.col.forecasts.countDocuments()).toBe(0)
  })

  it("rests a gtd order at the agent's price with its plan and exits", async () => {
    const d = await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.62, maxPrice: 0.44, decider: "agent", conviction: 6, thesis: "x", tif: "gtd", takeProfit: 0.6, stop: 0.3 })
    expect(d).toMatchObject({ status: "executed", price: 0.44 })
    expect(d.reason).toMatch(/^resting: buy \d+ Yes at 44¢ until /)
    expect(broker.submitted[0]).toMatchObject({ time_in_force: "gtd", limit_price: "0.44", expires_at: expect.any(String) })
    expect(await db.col.plans.findOne({})).toMatchObject({ book: "agent", entry_price: 0.44, take_profit: 0.6, stop: 0.3 })
    expect(eventsOf(w.events, "order.filled")).toHaveLength(0)
  })

  it("an ioc above the most it pays is refused", async () => {
    expect(await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.7, maxPrice: 0.44, decider: "agent", conviction: 6, thesis: "x" })).toMatchObject({ reason: "the ask 47¢ is above the most it pays, 44¢" })
  })

  it("runs one request at a time", async () => {
    w.move(OTHER, 0.45, 0.47)
    w.settings.current.risk.max_open_positions = 1
    const [a, b] = await Promise.all([coreBuy(), w.exec.enter({ symbol: OTHER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "x" })])
    expect([a.status, b.status]).toEqual(["executed", "rejected"])
    expect(b.reason).toBe("max open positions (1) reached")
    expect(w.cycleStates).toEqual(["executing", "idle", "executing", "idle"])
  })
})

describe("exit", () => {
  it("sells the whole position at Alpaca's bid (a day limit, cancelled if it rests), closes the plan and reports the P&L after fees", async () => {
    await coreBuy()
    w.move(TICKER, 0.55, 0.56)
    const d = await w.exec.exit({ symbol: TICKER, outcome: "yes", reason: "closed by the owner", decider: "owner", triggerKind: "manual" })
    expect(d).toMatchObject({ status: "executed", action: "sell", decider: "owner", qty: 2_040, price: 0.55, trigger_kind: "manual" })
    expect(broker.submitted.at(-1)).toMatchObject({ side: "sell", limit_price: "0.55", time_in_force: "day", event_outcome: "yes", qty: "2040" })
    expect(broker.holdings.size).toBe(0)
    expect(await db.col.plans.countDocuments()).toBe(0)
    // 2,040 × (55¢ − 2¢ − (47¢ + 2¢)) = $81.60.
    expect(eventsOf(w.events, "position.closed")).toEqual([{ symbol: TICKER, outcome: "yes", realized_pnl_usd: 81.6, return_pct: 8.16, reason: "closed by the owner" }])
    expect(w.alerts.at(-1)).toMatchObject({ level: "success", title: expect.stringContaining("Sold 2040 Yes"), message: expect.stringContaining("Made $81.60") })
  })

  it("sells No at 1 − the Yes ask, and is allowed while paused or halted", async () => {
    broker.setPosition(TICKER, "no", 100, 0.5)
    w.state.state.status = "halted"
    w.state.state.kill_switch.engaged = true
    const d = await w.exec.exit({ symbol: TICKER, outcome: "no", reason: "the owner's liquidating kill switch", decider: "owner" })
    expect(d).toMatchObject({ status: "executed", price: 0.53 })
  })

  it("refuses a sale the bot itself asks for: every position is held until its market settles", async () => {
    await coreBuy()
    w.move(TICKER, 0.2, 0.22)
    const sent = broker.submitted.length
    for (const decider of ["core", "agent", "rules"] as const) {
      const d = await w.exec.exit({ symbol: TICKER, outcome: "yes", reason: "the price fell", decider })
      expect(d).toMatchObject({ status: "rejected", action: "sell", decider, reason: "positions are held until their market settles: only the owner sells" })
      expect(d.checks).toEqual([expect.objectContaining({ name: "held to settlement", ok: false })])
    }
    expect(broker.submitted.length).toBe(sent)
    expect(broker.holdings.get(TICKER)).toMatchObject({ qty: 2_040 })
    expect(await db.col.plans.countDocuments()).toBe(1)
  })

  it("cancels the bot's open orders on the market first", async () => {
    broker.setPosition(TICKER, "yes", 100, 0.4)
    broker.orders.push(alpacaOrder({ id: "tp", client_order_id: "pmb-agent-tp", side: "sell", status: "accepted", filled_qty: "0", filled_avg_price: null, qty: "100", time_in_force: "gtc", limit_price: "0.9" }))
    expect(await w.exec.exit({ symbol: TICKER, outcome: "yes", reason: "owner", decider: "owner" })).toMatchObject({ status: "executed", qty: 100 })
    expect(broker.orders.find((o) => o.id === "tp")!.status).toBe("canceled")
  })

  it("rejects what isn't held, and fails without a buyer", async () => {
    expect(await w.exec.exit({ symbol: TICKER, outcome: "yes", reason: "x", decider: "owner" })).toMatchObject({ status: "rejected", reason: "no Yes position on this market" })
    broker.setPosition(TICKER, "yes", 10, 0.4)
    broker.setQuote(TICKER, null, 0.5)
    expect(await w.exec.exit({ symbol: TICKER, outcome: "yes", reason: "x", decider: "owner" })).toMatchObject({ status: "rejected", reason: "no Yes buyer on Alpaca" })
  })
})

describe("adjust, hold and cancel", () => {
  it("sets the plan's exits around the bid and records the agent's review", async () => {
    await coreBuy()
    const d = await w.exec.adjustExits({ symbol: TICKER, outcome: "yes", takeProfit: 0.7, stop: 0.5, decider: "agent", probability: 0.66, rationale: "x" })
    // The stop above the 45¢ bid would sell at once: dropped.
    expect(d).toMatchObject({ status: "executed", reason: "take-profit 70¢, stop none; stop 50¢ isn't below the bid 45¢: none" })
    expect(await db.col.plans.findOne({})).toMatchObject({ take_profit: 0.7, stop: null, probability: 0.66, last_review_price: 0.45 })
    const h = await w.exec.hold({ symbol: TICKER, outcome: "yes", probability: 0.64, decider: "agent", rationale: "nothing changed" })
    expect(h).toMatchObject({ status: "noop", action: "hold", reason: "holding" })
    expect((await db.col.plans.findOne({}))!.probability).toBe(0.64)
    expect(await w.exec.hold({ symbol: TICKER, outcome: "no", decider: "agent", rationale: "x" })).toMatchObject({ status: "noop", reason: "hold on No, which isn't held" })
  })

  it("cancels only the bot's own open orders", async () => {
    broker.orders.push(alpacaOrder({ id: "mine", client_order_id: "pmb-agent-1", status: "accepted", filled_qty: "0" }), alpacaOrder({ id: "theirs", client_order_id: "manual-1", status: "accepted", filled_qty: "0" }))
    expect(await w.exec.cancelOrder("mine")).toBe("canceled " + TICKER)
    expect(broker.orders.find((o) => o.id === "mine")!.status).toBe("canceled")
    await expect(w.exec.cancelOrder("theirs")).rejects.toThrow("not one of this bot's orders")
    await expect(w.exec.cancelOrder("mine")).rejects.toThrow("the order is already canceled")
  })
})
