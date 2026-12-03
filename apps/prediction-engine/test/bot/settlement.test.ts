import { planId } from "@mb/prediction-core/db"
import { beforeEach, describe, expect, it } from "vitest"
import { recordForecast } from "../../src/bot/ledger"
import { pendingPayouts } from "../../src/bot/risk"
import { payoutPerContract, reconcileCash, settleHeld } from "../../src/bot/settlement"
import { fakeBroker, type FakeBroker } from "../helpers/broker"
import { eventsOf, makeWorld, type World } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { OTHER, TICKER } from "../helpers/factories"

const db = useTestDb()
let w: World
let broker: FakeBroker

beforeEach(async () => {
  broker = fakeBroker()
  w = await makeWorld(db.col, { broker })
  await w.market(TICKER, { bid: 0.45, ask: 0.47 })
  await w.market(OTHER, { bid: 0.51, ask: 0.53 })
})

/** A core buy of Yes at 47¢ (2,040 contracts), through the execution path. */
const buy = () => w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "Books 60%." })

describe("payoutPerContract", () => {
  it("pays $1 on the right side, the split value on a void, else refunds", () => {
    expect(payoutPerContract({ value: "yes", yes_payout: 1 }, "yes", 0.4)).toBe(1)
    expect(payoutPerContract({ value: "yes", yes_payout: 1 }, "no", 0.4)).toBe(0)
    expect(payoutPerContract({ value: "no", yes_payout: 0 }, "no", 0.4)).toBe(1)
    expect(payoutPerContract({ value: "void", yes_payout: 0.5 }, "no", 0.4)).toBe(0.5)
    expect(payoutPerContract({ value: "void", yes_payout: 0.3 }, "no", 0.4)).toBe(0.7)
    expect(payoutPerContract({ value: "void", yes_payout: null }, "yes", 0.4)).toBe(0.4)
  })
})

describe("settleHeld", () => {
  it("books a win at once: payout, P&L net of fees, the ledger scored, the plan closed", async () => {
    await buy()
    w.kalshi.settle(TICKER, "yes")
    broker.settle(TICKER, "yes", { pay: false })
    const notes = await settleHeld(w.ctx, await broker.client.getPositions())
    expect(notes).toEqual([`${TICKER}: settled yes, won (P&L 1040.4)`])
    const s = await db.col.settlements.findOne({ _id: planId(TICKER, "yes") })
    // 2,040 × $1 − 2,040 × 47¢ − 2,040 × 2¢.
    expect(s).toMatchObject({ result: "yes", won: true, qty: 2_040, cost_usd: 958.8, fees_usd: 40.8, payout_usd: 2_040, pnl_usd: 1_040.4, book: "core", model: "sports", cash_reconciled_at: null })
    expect(await db.col.plans.countDocuments()).toBe(0)
    expect(await db.col.forecasts.findOne({})).toMatchObject({ result: "yes", brier: 0.16, market_brier: 0.2916, resolved_at: expect.any(Date) })
    expect(await db.col.markets.findOne({ _id: TICKER })).toMatchObject({ result: { value: "yes" }, status: "settled" })
    expect(eventsOf(w.events, "position.settled")).toEqual([{ symbol: TICKER, outcome: "yes", result: "yes", won: true, qty: 2_040, payout_usd: 2_040, pnl_usd: 1_040.4 }])
    expect(w.alerts.at(-1)).toMatchObject({ level: "success", title: `Won $2,040.00 on "SEA wins"` })
    // Alpaca hasn't paid yet: the payout counts toward equity meanwhile.
    expect(await pendingPayouts(db.col, new Set())).toBe(2_040)
    // Settling twice does nothing.
    expect(await settleHeld(w.ctx, [])).toEqual([])
    expect(await db.col.settlements.countDocuments()).toBe(1)
  })

  it("books a loss, reconciled at once (nothing to pay)", async () => {
    await buy()
    w.kalshi.settle(TICKER, "no")
    broker.settle(TICKER, "no")
    await settleHeld(w.ctx, [])
    expect(await db.col.settlements.findOne({})).toMatchObject({ result: "no", won: false, payout_usd: 0, pnl_usd: -999.6, cash_reconciled_at: expect.any(Date) })
    expect(w.alerts.at(-1)!.title).toBe(`Lost $999.60 on "SEA wins"`)
    expect((await db.col.forecasts.findOne({}))!.brier).toBeCloseTo(0.36)
  })

  it("a void market is neither won nor lost, and scores no forecast", async () => {
    await buy()
    w.kalshi.settle(TICKER, "void", 0.5)
    await settleHeld(w.ctx, null)
    const s = await db.col.settlements.findOne({})
    expect(s).toMatchObject({ result: "void", won: false, payout_usd: 1_020, pnl_usd: 20.4 })
    expect(await db.col.forecasts.findOne({})).toMatchObject({ result: "void", brier: null, market_brier: null })
  })

  it("settles only what is still held after a partial sale", async () => {
    await buy()
    w.move(TICKER, 0.5, 0.51)
    broker.holdings.get(TICKER)!.qty = 2_040
    // Sell part by hand at Alpaca, then sync the order into the books.
    const sold = await broker.client.submitOrder({ symbol: TICKER, qty: "1040", side: "sell", type: "limit", limit_price: "0.50", time_in_force: "day", event_outcome: "yes", client_order_id: "pmb-owner-1" })
    const { saveOrders } = await import("../../src/bot/orders")
    await saveOrders(db.col, [sold])
    w.kalshi.settle(TICKER, "yes")
    await settleHeld(w.ctx, await broker.client.getPositions())
    expect(await db.col.settlements.findOne({})).toMatchObject({ qty: 1_000, cost_usd: 470, fees_usd: 20, payout_usd: 1_000, pnl_usd: 510 })
  })

  it("adopts Alpaca's average for a position the books have no fills for", async () => {
    broker.setPosition(TICKER, "no", 100, 0.4)
    w.kalshi.settle(TICKER, "no")
    await settleHeld(w.ctx, await broker.client.getPositions())
    expect(await db.col.settlements.findOne({})).toMatchObject({ outcome: "no", qty: 100, cost_usd: 40, fees_usd: 2, payout_usd: 100, pnl_usd: 58, won: true })
  })

  it("leaves markets without a result alone, and scores forecasts on markets sold before they settled", async () => {
    await buy()
    await settleHeld(w.ctx, await broker.client.getPositions())
    expect(await db.col.settlements.countDocuments()).toBe(0)
    await recordForecast(db.col, { symbol: OTHER, event_ticker: "KXNFLGAME-26DEC07DALSEA", category: "sports", source: "agent", decision_id: null, p_yes: 0.3, market_p_yes: 0.52, close_time: new Date(Date.now() - 60_000) })
    w.kalshi.settle(OTHER, "no")
    await settleHeld(w.ctx, await broker.client.getPositions())
    expect(await db.col.forecasts.findOne({ symbol: OTHER })).toMatchObject({ result: "no", brier: 0.09 })
  })
})

describe("reconcileCash", () => {
  it("marks a settlement once Alpaca's non-trade activity names its market", async () => {
    await buy()
    w.kalshi.settle(TICKER, "yes")
    broker.settle(TICKER, "yes", { pay: false })
    await settleHeld(w.ctx, [])
    expect(await reconcileCash(w.ctx)).toBe(0)
    broker.payout(TICKER, 2_040)
    expect(await reconcileCash(w.ctx)).toBe(1)
    expect((await db.col.settlements.findOne({}))!.cash_reconciled_at).toBeInstanceOf(Date)
    expect(await pendingPayouts(db.col, new Set())).toBe(0)
  })

  it("does nothing without the broker", async () => {
    const none = await makeWorld(db.col, { broker: null })
    expect(await reconcileCash(none.ctx)).toBe(0)
  })
})
