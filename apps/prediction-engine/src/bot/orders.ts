import { randomUUID } from "node:crypto"
import type { AlpacaOrder, EventOutcome, NewEventOrder } from "@mb/prediction-core/alpaca"
import type { OrderDoc, OrderRole } from "@mb/prediction-core/db"
import type { Decider } from "@mb/prediction-core/events"
import { type Fill, ORDER_PREFIX } from "@mb/prediction-core/fills"
import { marketDay } from "@mb/prediction-core/time"
import type { AnyBulkWriteOperation, Filter } from "mongodb"
import type { Alpaca } from "../alpaca/client"
import type { Collections } from "../db/mongo"

/**
 * Keeps the `orders` collection in sync with Alpaca so every fill is recorded. Orders arrive three
 * ways: right after the bot places them, from the trade_updates stream (if Alpaca sends it for
 * event contracts), and from a periodic REST sync that catches anything else. An order Alpaca
 * refused outright has no Alpaca id: it is kept under its client id, with Alpaca's message verbatim
 * in `reject_reason`.
 */

/** Statuses after which an order never changes. */
export const TERMINAL = new Set(["filled", "canceled", "expired", "replaced", "rejected", "suspended", "stopped", "done_for_day"])
/** Statuses waitForFill stops at. */
const FINAL = new Set(["filled", "canceled", "expired", "rejected", "suspended", "stopped", "done_for_day"])

/** `pmb-<kind>-<uuid>`: every order this bot sends. */
export const clientId = (kind: string) => `${ORDER_PREFIX}${kind}-${randomUUID()}`

/** Whether a client order id is one of this bot's. */
export const isOurs = (clientOrderId: string | null | undefined) => !!clientOrderId?.startsWith(ORDER_PREFIX)

/** An event-contract order (anything else on the account is never this bot's). */
export const isEventOrder = (o: Pick<AlpacaOrder, "asset_class" | "event_outcome" | "client_order_id">) => o.asset_class === "event_contract" || !!o.event_outcome || isOurs(o.client_order_id)

export const isOpenStatus = (status: string) => !TERMINAL.has(status)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Polls an order until it reaches a final state or the timeout passes. */
export const waitForFill = async (alpaca: Pick<Alpaca, "getOrder">, order: AlpacaOrder, timeoutMs = 10_000): Promise<AlpacaOrder> => {
  let current = order
  const started = Date.now()
  while (!FINAL.has(current.status) && Date.now() - started < timeoutMs) {
    await sleep(500)
    current = await alpaca.getOrder(order.id)
  }
  return current
}

const toNumber = (value: string | null | undefined) => (value === null || value === undefined || value === "" ? null : Number(value))
const toDate = (value: string | null | undefined) => (value ? new Date(value) : null)

/**
 * The side of each order this bot sent, by client order id. Alpaca's trade_updates stream leaves
 * `event_outcome` out of event-contract orders, and reports a fill within milliseconds, before the
 * execution path saves its order (2026-12-03): the stream's copy takes its side from here. Bounded:
 * only orders just sent matter.
 */
const sentSides = new Map<string, EventOutcome>()

/** Records the side of an order about to be sent. */
export const rememberSide = (clientOrderId: string, outcome: EventOutcome) => {
  sentSides.set(clientOrderId, outcome)
  if (sentSides.size > 2_000) sentSides.delete(sentSides.keys().next().value!)
}

/** The side an order names itself (Alpaca's REST copies do; its stream's don't). */
const namedSide = (order: Pick<AlpacaOrder, "event_outcome">): EventOutcome | null => (order.event_outcome === "yes" || order.event_outcome === "no" ? order.event_outcome : null)

/** An order's side: the one it names, else the one this bot sent it with, else `fallback`. */
export const orderOutcome = (order: Pick<AlpacaOrder, "event_outcome" | "client_order_id">, fallback: EventOutcome | null = null): EventOutcome | null =>
  namedSide(order) ?? sentSides.get(order.client_order_id) ?? fallback

export type OrderLinks = { decisionId?: string | null; decider?: Decider | null; outcome?: EventOutcome; role?: OrderRole }

/** Fields that describe what the order is (set once; the side is set by `saveOrders`). */
const identity = (order: AlpacaOrder, links: OrderLinks) => ({
  client_order_id: order.client_order_id,
  symbol: order.symbol,
  side: order.side,
  role: links.role ?? (order.side === "buy" ? ("entry" as const) : ("exit" as const)),
  time_in_force: order.time_in_force,
  created_at: new Date(order.created_at),
})

/** Fields that change as the order works. */
const progress = (order: AlpacaOrder) => {
  const filledAt = toDate(order.filled_at)
  return {
    qty: toNumber(order.qty) ?? 0,
    filled_qty: Number(order.filled_qty ?? 0),
    filled_avg_price: toNumber(order.filled_avg_price),
    limit_price: toNumber(order.limit_price),
    status: order.status,
    submitted_at: toDate(order.submitted_at),
    filled_at: filledAt,
    canceled_at: toDate(order.canceled_at),
    expires_at: toDate(order.expires_at ?? order.expired_at),
    trading_day: marketDay(filledAt ?? new Date(order.created_at)),
    synced_at: new Date(),
  }
}

/**
 * Upserts Alpaca orders. `links` ties newly placed orders to the decision (and decider) that caused
 * them. The side an order names is always written (so a REST sync corrects a side the stream's copy
 * left to a guess); without it, the side is set only on insert.
 */
export const saveOrders = async (col: Pick<Collections, "orders">, orders: AlpacaOrder[], links: OrderLinks = {}) => {
  if (!orders.length) return
  const ops: AnyBulkWriteOperation<OrderDoc>[] = orders.map((order) => {
    const named = namedSide(order)
    return {
      updateOne: {
        filter: { _id: order.id },
        update: {
          $set: {
            ...progress(order),
            ...(named ? { outcome: named } : {}),
            ...(links.decisionId ? { decision_id: links.decisionId } : {}),
            ...(links.decider ? { decider: links.decider } : {}),
          },
          $setOnInsert: {
            ...identity(order, links),
            ...(named ? {} : { outcome: orderOutcome(order, links.outcome ?? null) ?? ("yes" as EventOutcome) }),
            reject_reason: null,
            ...(links.decisionId ? {} : { decision_id: null }),
            ...(links.decider ? {} : { decider: null }),
          },
        },
        upsert: true,
      },
    }
  })
  await col.orders.bulkWrite(ops, { ordered: false })
}

/** An order Alpaca refused outright (no Alpaca id): kept under its client id with Alpaca's message verbatim. */
export const saveRejectedOrder = async (col: Pick<Collections, "orders">, req: NewEventOrder & { client_order_id: string }, reason: string, links: OrderLinks = {}, now = new Date()) => {
  const doc: OrderDoc = {
    _id: req.client_order_id,
    client_order_id: req.client_order_id,
    symbol: req.symbol,
    outcome: req.event_outcome,
    side: req.side,
    role: links.role ?? (req.side === "buy" ? "entry" : "exit"),
    time_in_force: req.time_in_force,
    qty: Number(req.qty),
    filled_qty: 0,
    filled_avg_price: null,
    limit_price: Number(req.limit_price),
    status: "rejected",
    created_at: now,
    submitted_at: null,
    filled_at: null,
    canceled_at: null,
    expires_at: req.expires_at ? new Date(req.expires_at) : null,
    trading_day: marketDay(now),
    decision_id: links.decisionId ?? null,
    decider: links.decider ?? null,
    reject_reason: reason,
    synced_at: now,
  }
  await col.orders.replaceOne({ _id: doc._id }, doc, { upsert: true })
  return doc
}

/**
 * Pulls recent event-contract orders (default: the last 14 days) plus every order still recorded
 * as open, so nothing that fills late is missed. Returns how many orders it saw.
 */
export const syncOrders = async (col: Pick<Collections, "orders">, alpaca: Pick<Alpaca, "listOrders" | "getOrder">, lookbackDays = 14): Promise<number> => {
  const since = new Date(Date.now() - lookbackDays * 86_400_000)
  const fetched: AlpacaOrder[] = []
  let until: string | undefined
  for (let page = 0; page < 10; page++) {
    const batch = await alpaca.listOrders({ status: "all", after: since.toISOString(), until, limit: 500, direction: "desc" })
    fetched.push(...batch)
    if (batch.length < 500) break
    until = batch[batch.length - 1]!.submitted_at ?? batch[batch.length - 1]!.created_at
  }
  const ours = fetched.filter(isEventOrder)
  await saveOrders(col, ours)
  const seen = new Set(ours.map((o) => o.id))
  // An open order that has dropped out of the list (older than the lookback) is read on its own.
  const stale = await col.orders.find({ status: { $nin: [...TERMINAL] }, _id: { $nin: [...seen] } }, { projection: { _id: 1 } }).limit(50).toArray()
  const refreshed = await Promise.all(stale.map((o) => alpaca.getOrder(o._id).catch(() => null)))
  await saveOrders(col, refreshed.filter((o): o is AlpacaOrder => o !== null))
  return ours.length
}

/** The bot's open orders on record (optionally for one market). */
export const openOrders = (col: Pick<Collections, "orders">, symbol?: string) =>
  col.orders.find({ status: { $nin: [...TERMINAL] }, ...(symbol ? { symbol } : {}) }).toArray()

/** Every fill on record (optionally filtered), oldest first, as @mb/prediction-core/fills reads them. */
export const loadFills = async (col: Pick<Collections, "orders">, filter: Filter<OrderDoc> = {}): Promise<Fill[]> => {
  const docs = await col.orders.find({ ...filter, filled_qty: { $gt: 0 } }).sort({ filled_at: 1, created_at: 1 }).toArray()
  return docs.flatMap((d) =>
    d.filled_avg_price === null ? [] : [{ symbol: d.symbol, outcome: d.outcome, side: d.side, qty: d.filled_qty, price: d.filled_avg_price, at: d.filled_at ?? d.submitted_at ?? d.created_at, order_id: d._id }],
  )
}
