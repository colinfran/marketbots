import type { EventOutcome, TradeUpdate } from "@mb/prediction-core/alpaca"
import type { EventBus } from "../bus/event-bus"
import type { TradingContext } from "./context"
import { cents, side as sideLabel } from "./format"
import { isEventOrder, orderOutcome, saveOrders } from "./orders"

/**
 * Alpaca's trade updates into the books and the live feed: the order is saved, and fills, cancels
 * and rejections are streamed. Fills are announced once per order and quantity, whichever of the
 * execution path (which waits for its own fills) and the trade stream sees them first.
 */

/** Order id → the filled quantity last announced. Bounded: only recent orders matter. */
const announced = new Map<string, number>()

/** Streams `order.filled` for an order's fill unless that quantity was already announced. Returns whether it did. */
export const announceFill = (bus: Pick<EventBus, "emit">, f: { id: string; symbol: string; outcome: EventOutcome; side: string; filled_qty: number; price: number; qty: number }): boolean => {
  if (!(f.filled_qty > 0) || (announced.get(f.id) ?? 0) >= f.filled_qty) return false
  announced.set(f.id, f.filled_qty)
  if (announced.size > 2_000) announced.delete(announced.keys().next().value!)
  const partial = f.filled_qty < f.qty
  bus.emit(
    "order.filled",
    { order_id: f.id, symbol: f.symbol, outcome: f.outcome, side: f.side, qty: f.filled_qty, price: f.price, partial },
    { summary: `${partial ? "Partially filled" : "Filled"}: ${f.side} ${f.filled_qty} ${sideLabel(f.outcome)} ${f.symbol} at ${cents(f.price)}`, instrument: f.symbol },
  )
  return true
}

export const handleTradeUpdate = async (ctx: Pick<TradingContext, "col" | "bus">, update: TradeUpdate): Promise<{ filled: boolean }> => {
  const { col, bus } = ctx
  const order = update.order
  if (!order || !isEventOrder(order)) return { filled: false }
  await saveOrders(col, [order])
  // The stream's orders don't name their side: the one this bot sent, else the one on record.
  const outcome: EventOutcome = orderOutcome(order) ?? (await col.orders.findOne({ _id: order.id }, { projection: { outcome: 1 } }))?.outcome ?? "yes"
  const label = `${order.side} ${sideLabel(outcome)} ${order.symbol}`
  switch (update.event) {
    case "fill":
    case "partial_fill": {
      const filled = Number(order.filled_qty ?? update.qty ?? 0)
      const price = Number(order.filled_avg_price ?? update.price ?? 0)
      announceFill(bus, { id: order.id, symbol: order.symbol, outcome, side: order.side, filled_qty: filled, price, qty: Number(order.qty ?? filled) })
      return { filled: true }
    }
    case "canceled":
    case "expired":
    case "done_for_day":
      bus.emit("order.canceled", { order_id: order.id, symbol: order.symbol, reason: update.event }, { summary: `Order ${update.event.replace(/_/g, " ")}: ${label}`, instrument: order.symbol, level: "debug" })
      return { filled: false }
    case "rejected":
      bus.emit("order.rejected", { order_id: order.id, symbol: order.symbol, reason: "rejected by Alpaca" }, { summary: `Order rejected: ${label}`, instrument: order.symbol, level: "warn" })
      return { filled: false }
    default:
      bus.emit("order.updated", { order_id: order.id, symbol: order.symbol, status: order.status, filled_qty: Number(order.filled_qty ?? 0) }, { summary: `Order ${update.event.replace(/_/g, " ")}: ${label}`, instrument: order.symbol, level: "debug" })
      return { filled: false }
  }
}
