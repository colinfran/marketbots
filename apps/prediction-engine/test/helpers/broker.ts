import type {
  AlpacaAccount,
  AlpacaActivity,
  AlpacaOrder,
  AlpacaPosition,
  EventContract,
  EventOutcome,
  EventQuote,
  EventSeries,
  NewEventOrder,
  PortfolioHistory,
} from "@mb/prediction-core/alpaca"
import { vi } from "vitest"
import { type Alpaca, AlpacaError } from "../../src/alpaca/client"

/**
 * An in-memory Alpaca paper account for event contracts. `broker.client` is an `Alpaca` whose
 * every method is a spy backed by this state, so the bot's code runs unchanged against a broker
 * that behaves like the real one as documented on 2026-12-02 (docs/plans/PREDICTION.md §1):
 *
 * - limit orders only, whole contracts, `event_outcome` required, prices 0.01–0.99
 * - a buy fills at the lowest ask when its limit is at or above it, a sell at the highest bid,
 *   ignoring the size shown (paper fills ignore depth); a buy with no ask (a sell with no bid) is
 *   rejected; `day`/`gtc`/`gtd` rest until they cross; `ioc` and `fok` are rejected, as Alpaca's
 *   paper simulator does on event contracts (probed 2026-12-03), though its docs list them
 * - cash only, long only: no selling what isn't held, no holding both sides of a market or an open
 *   order on the other side (403: "cannot open no while yes is held for this market")
 * - settlement: the position closes by itself; the payout arrives later as a non-trade activity
 *
 * Fees aren't charged (the docs don't say whether paper charges them; the bot counts them anyway).
 */

const OPEN = new Set(["new", "accepted", "pending_new", "partially_filled"])
export const isOpenStatus = (status: string) => OPEN.has(status)

type Holding = { outcome: EventOutcome; qty: number; avg: number }
/** Alpaca's Yes touch for a market (its No side is the mirror). */
type Touch = { bid: number | null; ask: number | null }

const clone = <T>(value: T): T => structuredClone(value)
const r4 = (n: number) => Math.round(n * 10_000) / 10_000

let nextBroker = 0

export class FakeBroker {
  cash = 10_000
  /** Yesterday's closing equity. null = same as current equity (a flat day). */
  lastEquity: number | null = null
  readonly quotes = new Map<string, Touch>()
  readonly holdings = new Map<string, Holding>()
  orders: AlpacaOrder[] = []
  activities: AlpacaActivity[] = []
  /** Markets Alpaca lists as active ("all": any market with a quote). */
  listed: "all" | Set<string> = "all"
  series: EventSeries[] = []
  readonly history = new Map<string, PortfolioHistory>()
  /** fill = marketable orders fill; rest = every order rests (accepted); reject = Alpaca rejects them after accepting. */
  fillMode: "fill" | "rest" | "reject" = "fill"
  /** Errors thrown by the next submitOrder calls, in order. */
  readonly submitErrors: Error[] = []
  /** Every order request received, including refused ones. */
  readonly submitted: NewEventOrder[] = []
  private seq = 0
  readonly client: Alpaca

  constructor() {
    const methods = [
      "getAccount",
      "getClock",
      "getPositions",
      "listOrders",
      "getOrder",
      "getOrderByClientId",
      "submitOrder",
      "cancelOrder",
      "getActivities",
      "getPortfolioHistory",
      "listSeries",
      "listEvents",
      "listContracts",
      "latestQuotes",
      "snapshots",
      "bars",
    ] as const
    this.client = Object.fromEntries(methods.map((name) => [name, vi.fn((...args: unknown[]) => (this[name] as (...a: unknown[]) => unknown)(...args))])) as unknown as Alpaca
    Object.defineProperty(this.client, "requests", { get: () => 0 })
  }

  // ─── State helpers for tests ──────────────────────────────────────────────

  /** Alpaca's Yes bid and ask for a market. */
  setQuote(symbol: string, bid: number | null, ask: number | null) {
    this.quotes.set(symbol, { bid, ask })
    return this
  }

  /** Opens a position directly (no order), e.g. one the bot already holds. */
  setPosition(symbol: string, outcome: EventOutcome, qty: number, avg: number) {
    this.holdings.set(symbol, { outcome, qty, avg })
    this.cash -= qty * avg
    return this
  }

  /** Settles a market: the position closes; with `pay` the payout arrives now as a non-trade activity. */
  settle(symbol: string, result: "yes" | "no", { pay = true }: { pay?: boolean } = {}) {
    const h = this.holdings.get(symbol)
    this.holdings.delete(symbol)
    for (const o of this.openOrders(symbol)) this.markCanceled(o)
    if (h && pay && h.outcome === result) this.payout(symbol, h.qty)
  }

  /** A settlement payout arriving (as Alpaca's non-trade activity). */
  payout(symbol: string, qty: number) {
    this.cash += qty
    this.activities.push({ id: `act-${++this.seq}`, activity_type: "EVENTSETTLE", date: new Date().toISOString().slice(0, 10), transaction_time: new Date().toISOString(), net_amount: String(qty), symbol, description: `Settlement of ${symbol}` })
  }

  openOrders(symbol?: string) {
    return this.orders.filter((o) => isOpenStatus(o.status) && (!symbol || o.symbol === symbol))
  }

  /** Fills every resting order the current quotes cross (a test moves a quote, then calls this). */
  cross() {
    for (const o of this.openOrders()) {
      const price = this.touchFor(o.symbol, o.event_outcome as EventOutcome, o.side)
      if (price !== null && (o.side === "buy" ? Number(o.limit_price) >= price - 1e-9 : Number(o.limit_price) <= price + 1e-9)) this.fill(o, price)
    }
  }

  private markOf(symbol: string, h: Holding) {
    const t = this.quotes.get(symbol)
    if (!t) return h.avg
    const bid = h.outcome === "yes" ? t.bid : t.ask !== null ? r4(1 - t.ask) : null
    return bid ?? h.avg
  }

  get equity() {
    let value = this.cash
    for (const [symbol, h] of this.holdings) value += h.qty * this.markOf(symbol, h)
    return value
  }

  // ─── Broker behaviour ─────────────────────────────────────────────────────

  account(): AlpacaAccount {
    const equity = this.equity
    return {
      status: "ACTIVE",
      currency: "USD",
      cash: String(this.cash),
      equity: String(equity),
      last_equity: String(this.lastEquity ?? equity),
      buying_power: String(this.cash * 2),
      portfolio_value: String(equity),
      long_market_value: String(equity - this.cash),
      position_market_value: String(equity - this.cash),
      accrued_fees: "0",
      trading_blocked: false,
      account_blocked: false,
    }
  }

  position(symbol: string): AlpacaPosition {
    const h = this.holdings.get(symbol)!
    const price = this.markOf(symbol, h)
    const reserved = this.openOrders(symbol)
      .filter((o) => o.side === "sell")
      .reduce((s, o) => s + Number(o.qty) - Number(o.filled_qty), 0)
    return {
      asset_id: `asset-${symbol}`,
      symbol,
      exchange: "kalshi",
      asset_class: "event_contract",
      event_outcome: h.outcome,
      qty: String(h.qty),
      qty_available: String(h.qty - reserved),
      side: "long",
      avg_entry_price: String(h.avg),
      cost_basis: String(r4(h.qty * h.avg)),
      market_value: String(r4(h.qty * price)),
      current_price: String(price),
      unrealized_pl: String(r4(h.qty * (price - h.avg))),
    }
  }

  /** What a market order would pay (buy) or get (sell) on `outcome` at the touch; null without a counterparty. */
  private touchFor(symbol: string, outcome: EventOutcome, side: "buy" | "sell"): number | null {
    const t = this.quotes.get(symbol)
    if (!t) return null
    if (side === "buy") return outcome === "yes" ? t.ask : t.bid !== null ? r4(1 - t.bid) : null
    return outcome === "yes" ? t.bid : t.ask !== null ? r4(1 - t.ask) : null
  }

  /** Ids long enough for the commands' order ids (Alpaca's are UUIDs). */
  /** Unique across brokers too, like Alpaca's UUIDs (fill announcements are de-duplicated by order id). */
  private nextId(kind: string) {
    this.seq += 1
    return `${kind}-${this.instance}-${String(this.seq).padStart(8, "0")}`
  }

  private readonly instance = String((nextBroker += 1)).padStart(4, "0")

  private markCanceled(o: AlpacaOrder) {
    o.status = "canceled"
    o.canceled_at = new Date().toISOString()
  }

  private fill(o: AlpacaOrder, price: number) {
    const qty = Number(o.qty)
    const outcome = o.event_outcome as EventOutcome
    Object.assign(o, { status: "filled", filled_qty: String(qty), filled_avg_price: String(price), filled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    const h = this.holdings.get(o.symbol)
    if (o.side === "buy") {
      const before = h?.qty ?? 0
      this.holdings.set(o.symbol, { outcome, qty: before + qty, avg: h ? (before * h.avg + qty * price) / (before + qty) : price })
      this.cash -= qty * price
    } else {
      const left = (h?.qty ?? 0) - qty
      if (left <= 0) this.holdings.delete(o.symbol)
      else h!.qty = left
      this.cash += qty * price
    }
  }

  submitOrder = async (req: NewEventOrder): Promise<AlpacaOrder> => {
    this.submitted.push(clone(req))
    const error = this.submitErrors.shift()
    if (error) throw error
    const duplicate = req.client_order_id ? this.orders.find((o) => o.client_order_id === req.client_order_id) : undefined
    if (duplicate) return clone(duplicate)
    const refuse = (status: number, message: string) => new AlpacaError(status, `Alpaca POST /v2/orders failed (${status}): ${message}`, message)
    if (req.type !== "limit") throw refuse(422, "only limit orders are supported for event contracts")
    if (req.event_outcome !== "yes" && req.event_outcome !== "no") throw refuse(422, "event_outcome is required for event contracts")
    const qty = Number(req.qty)
    const limit = Number(req.limit_price)
    if (!Number.isInteger(qty) || qty < 1) throw refuse(422, "qty must be a whole number of contracts")
    if (!(limit >= 0.01 && limit <= 0.99)) throw refuse(422, "limit_price must be between 0.01 and 0.99")
    const h = this.holdings.get(req.symbol)
    const other = req.event_outcome === "yes" ? "no" : "yes"
    if (req.side === "buy") {
      if (h && h.outcome !== req.event_outcome) throw refuse(403, `cannot open ${req.event_outcome} while ${h.outcome} is held for this market`)
      if (this.openOrders(req.symbol).some((o) => o.event_outcome === other)) throw refuse(403, `cannot open ${req.event_outcome} while an order for ${other} is open for this market`)
      if (qty * limit > this.cash + 1e-9) throw refuse(403, "insufficient buying power")
    } else {
      const available = h && h.outcome === req.event_outcome ? Number(this.position(req.symbol).qty_available) : 0
      if (qty > available + 1e-9) throw refuse(403, `insufficient qty available for order (requested: ${qty}, available: ${available})`)
    }
    const price = this.touchFor(req.symbol, req.event_outcome, req.side)
    const now = new Date().toISOString()
    const order: AlpacaOrder = {
      id: this.nextId("ord"),
      client_order_id: req.client_order_id ?? this.nextId("cid"),
      symbol: req.symbol,
      asset_class: "event_contract",
      event_outcome: req.event_outcome,
      side: req.side,
      type: "limit",
      order_class: "simple",
      time_in_force: req.time_in_force,
      qty: req.qty,
      filled_qty: "0",
      filled_avg_price: null,
      limit_price: req.limit_price,
      status: "accepted",
      created_at: now,
      submitted_at: now,
      updated_at: now,
      filled_at: null,
      canceled_at: null,
      expires_at: req.expires_at ?? null,
    }
    this.orders.push(order)
    if (price === null || req.time_in_force === "ioc" || req.time_in_force === "fok") {
      order.status = "rejected"
      order.failed_at = now
      return clone(order)
    }
    if (this.fillMode === "reject") {
      order.status = "rejected"
      order.failed_at = now
      return clone(order)
    }
    const crosses = req.side === "buy" ? limit >= price - 1e-9 : limit <= price + 1e-9
    if (this.fillMode === "fill" && crosses) this.fill(order, price)
    return clone(order)
  }

  cancelOrder = async (id: string): Promise<void> => {
    const o = this.orders.find((x) => x.id === id)
    if (!o) throw new AlpacaError(404, `Alpaca DELETE /v2/orders/${id} failed (404): order not found`, "order not found")
    if (isOpenStatus(o.status)) this.markCanceled(o)
  }

  listOrders = async (q: Parameters<Alpaca["listOrders"]>[0]): Promise<AlpacaOrder[]> => {
    const status = q.status ?? "open"
    const symbols = q.symbols ? new Set(q.symbols.split(",")) : null
    let list = this.orders.filter((o) => status === "all" || (status === "open" ? isOpenStatus(o.status) : !isOpenStatus(o.status)))
    if (symbols) list = list.filter((o) => symbols.has(o.symbol))
    if (q.after) list = list.filter((o) => new Date(o.created_at) > new Date(q.after!))
    if (q.until) list = list.filter((o) => new Date(o.created_at) < new Date(q.until!))
    list = [...list].sort((a, b) => (q.direction === "asc" ? 1 : -1) * a.created_at.localeCompare(b.created_at))
    return clone(list.slice(0, q.limit ?? 50))
  }

  getOrder = async (id: string): Promise<AlpacaOrder> => {
    const o = this.orders.find((x) => x.id === id)
    if (!o) throw new AlpacaError(404, `Alpaca GET /v2/orders/${id} failed (404): order not found`, "order not found")
    return clone(o)
  }

  getOrderByClientId = async (cid: string): Promise<AlpacaOrder> => {
    const o = this.orders.find((x) => x.client_order_id === cid)
    if (!o) throw new AlpacaError(404, "order not found", "order not found")
    return clone(o)
  }

  getAccount = async () => this.account()

  /** The US stock market's session; open unless a test closes it. */
  clockOpen = true
  getClock = async () => ({ is_open: this.clockOpen, next_open: "2026-12-03T09:30:00-05:00", next_close: "2026-12-03T16:00:00-05:00", timestamp: new Date().toISOString() })

  getPositions = async () => [...this.holdings.keys()].map((s) => this.position(s))

  getActivities = async (q: { after?: string } = {}) => clone(this.activities.filter((a) => !q.after || (a.transaction_time ?? "") >= q.after))

  getPortfolioHistory = async (period: string): Promise<PortfolioHistory> => {
    const h = this.history.get(period)
    if (!h) throw new AlpacaError(500, "history unavailable", "history unavailable")
    return clone(h)
  }

  listSeries = async () => clone(this.series)

  listEvents = async () => []

  listContracts = async (events: string[]): Promise<EventContract[]> =>
    [...this.quotes.keys()]
      .filter((s) => events.some((e) => s.startsWith(`${e}-`)))
      .map((symbol) => ({
        symbol,
        event_symbol: symbol.split("-").slice(0, -1).join("-"),
        title: symbol,
        status: this.listed === "all" || this.listed.has(symbol) ? "active" : "inactive",
        exchange_status: "active",
        exchange: "kalshi",
        contract_type: "binary",
      }))

  latestQuotes = async (symbols: string[]): Promise<Record<string, EventQuote>> => {
    const out: Record<string, EventQuote> = {}
    for (const s of symbols) {
      const t = this.quotes.get(s)
      if (!t) continue
      const f = (n: number | null) => (n === null ? "0" : n.toFixed(2))
      out[s] = { ybp: f(t.bid), ybs: "1000", yap: f(t.ask), yas: "1000", nbp: f(t.ask === null ? null : 1 - t.ask), nbs: "1000", nap: f(t.bid === null ? null : 1 - t.bid), nas: "1000", t: new Date().toISOString(), x: "kalshi" }
    }
    return out
  }

  snapshots = async () => ({})

  bars = async () => ({})
}

/** A fresh fake broker; pass `broker.client` wherever an `Alpaca` is expected. */
export const fakeBroker = () => new FakeBroker()
