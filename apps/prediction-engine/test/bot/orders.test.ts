import { describe, expect, it } from "vitest"
import { clientId, isEventOrder, loadFills, openOrders, orderOutcome, rememberSide, saveOrders, saveRejectedOrder, syncOrders } from "../../src/bot/orders"
import { handleTradeUpdate } from "../../src/bot/trade-updates"
import { fakeBroker } from "../helpers/broker"
import { eventsOf, makeWorld } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { alpacaOrder, TICKER } from "../helpers/factories"

const db = useTestDb()

describe("orders", () => {
  it("names every order pmb-<kind>-<uuid> and tells the bot's own orders apart", () => {
    expect(clientId("core")).toMatch(/^pmb-core-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(isEventOrder(alpacaOrder({ asset_class: "us_equity", event_outcome: null, client_order_id: "smb-buy-1" }))).toBe(false)
    expect(isEventOrder(alpacaOrder({ asset_class: undefined, event_outcome: "no", client_order_id: "x" }))).toBe(true)
  })

  it("keeps what an order is from its first save, and its progress from every save", async () => {
    const o = alpacaOrder({ id: "o1", status: "accepted", filled_qty: "0", filled_avg_price: null, filled_at: null, event_outcome: "no", time_in_force: "gtd", expires_at: "2026-12-04T00:00:00Z" })
    await saveOrders(db.col, [o], { decisionId: "d1", decider: "agent" })
    await saveOrders(db.col, [{ ...o, status: "filled", filled_qty: "10", filled_avg_price: "0.53", filled_at: new Date().toISOString(), event_outcome: null }])
    expect(await db.col.orders.findOne({ _id: "o1" })).toMatchObject({ outcome: "no", side: "buy", role: "entry", decision_id: "d1", decider: "agent", status: "filled", filled_qty: 10, filled_avg_price: 0.53, time_in_force: "gtd", expires_at: new Date("2026-12-04T00:00:00Z"), reject_reason: null })
    expect(await openOrders(db.col)).toEqual([])
    expect(await loadFills(db.col)).toEqual([expect.objectContaining({ symbol: TICKER, outcome: "no", side: "buy", qty: 10, price: 0.53, order_id: "o1" })])
  })

  it("takes the side the bot sent when an order doesn't name one, and the side Alpaca names over a guess", async () => {
    // A stream copy of an order this bot sent: the side it was sent with.
    rememberSide("pmb-agent-sent", "no")
    await saveOrders(db.col, [alpacaOrder({ id: "sent", client_order_id: "pmb-agent-sent", event_outcome: undefined })])
    expect((await db.col.orders.findOne({ _id: "sent" }))!.outcome).toBe("no")
    expect(orderOutcome({ client_order_id: "pmb-agent-sent", event_outcome: undefined })).toBe("no")
    // An order the bot didn't send (placed by hand at Alpaca) is guessed Yes, until Alpaca's REST copy names its side.
    const byHand = alpacaOrder({ id: "hand", client_order_id: "web-1", event_outcome: "no" })
    await saveOrders(db.col, [{ ...byHand, event_outcome: undefined }])
    expect((await db.col.orders.findOne({ _id: "hand" }))!.outcome).toBe("yes")
    const broker = fakeBroker()
    broker.orders.push(byHand)
    await syncOrders(db.col, broker.client)
    expect((await db.col.orders.findOne({ _id: "hand" }))!.outcome).toBe("no")
  })

  it("keeps an order Alpaca refused outright under its client id, with Alpaca's message", async () => {
    const doc = await saveRejectedOrder(db.col, { symbol: TICKER, qty: "5", side: "buy", type: "limit", limit_price: "0.40", time_in_force: "ioc", event_outcome: "yes", client_order_id: "pmb-agent-x" }, "insufficient buying power", { decisionId: "d2", decider: "agent" })
    expect(doc).toMatchObject({ _id: "pmb-agent-x", status: "rejected", reject_reason: "insufficient buying power", qty: 5, limit_price: 0.4, decision_id: "d2" })
    expect(await loadFills(db.col)).toEqual([])
  })

  it("syncs event-contract orders from Alpaca, leaving anything else on the account alone", async () => {
    const broker = fakeBroker()
    broker.orders.push(alpacaOrder({ id: "ev" }), alpacaOrder({ id: "stock", symbol: "AAPL", asset_class: "us_equity", event_outcome: null, client_order_id: "smb-buy-1" }))
    expect(await syncOrders(db.col, broker.client)).toBe(1)
    expect(await db.col.orders.distinct("_id")).toEqual(["ev"])
    // An open order no longer in the list is read on its own.
    await db.col.orders.insertOne({ ...(await db.col.orders.findOne({ _id: "ev" }))!, _id: "old", status: "accepted" })
    broker.orders.push(alpacaOrder({ id: "old", status: "canceled", created_at: "2026-01-01T00:00:00Z" }))
    await syncOrders(db.col, broker.client)
    expect((await db.col.orders.findOne({ _id: "old" }))!.status).toBe("canceled")
  })
})

describe("trade updates", () => {
  it("saves the order and announces each fill once, whoever sees it first", async () => {
    const w = await makeWorld(db.col)
    const order = alpacaOrder({ id: "t1", filled_qty: "10", qty: "10" })
    expect(await handleTradeUpdate(w.ctx, { event: "fill", order })).toEqual({ filled: true })
    expect(await handleTradeUpdate(w.ctx, { event: "fill", order })).toEqual({ filled: true })
    expect(eventsOf(w.events, "order.filled")).toHaveLength(1)
    expect(await db.col.orders.countDocuments()).toBe(1)
    await handleTradeUpdate(w.ctx, { event: "canceled", order: alpacaOrder({ id: "t2", status: "canceled", filled_qty: "0" }) })
    await handleTradeUpdate(w.ctx, { event: "rejected", order: alpacaOrder({ id: "t3", status: "rejected", filled_qty: "0" }) })
    await handleTradeUpdate(w.ctx, { event: "new", order: alpacaOrder({ id: "t4", status: "new", filled_qty: "0" }) })
    expect(w.events.map((e) => e.type)).toEqual(["order.filled", "order.canceled", "order.rejected", "order.updated"])
    // Other asset classes aren't this bot's.
    expect(await handleTradeUpdate(w.ctx, { event: "fill", order: alpacaOrder({ id: "s", asset_class: "us_equity", event_outcome: null, client_order_id: "smb-1" }) })).toEqual({ filled: false })
  })
})
