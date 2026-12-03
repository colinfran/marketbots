import { randomUUID } from "node:crypto"
import { TokenBucket } from "@mb/engine-kit/util/async"
import type {
  AlpacaAccount,
  AlpacaClock,
  AlpacaActivity,
  AlpacaOrder,
  AlpacaPosition,
  EventBar,
  EventContract,
  EventEvent,
  EventOutcome,
  EventQuote,
  EventSeries,
  NewEventOrder,
  PortfolioHistory,
} from "@mb/prediction-core/alpaca"
import { kNum } from "@mb/prediction-core/kalshi"
import type { Quote } from "@mb/prediction-core/markets"

/**
 * Minimal typed client for Alpaca's REST APIs, as the prediction bot uses them: the paper Trading
 * API (account, event-contract positions, limit orders with `event_outcome`, activities, equity
 * history) and the event-contract market data (series, events, contracts, latest quotes, snapshots,
 * bars), with the shapes seen in the read-only probe of 2026-12-02 (docs/plans/PREDICTION.md §1).
 *
 * Trading always goes to the PAPER endpoint: this bot only ever trades fake money. Prices for the
 * bot's polling come from Kalshi's public API; Alpaca is asked for the account, the orders and its
 * own quote right before each order (the price its paper fills use). One token bucket keeps the
 * trading and data calls together under the account's 200 requests a minute.
 */

export const TRADING_URL = "https://paper-api.alpaca.markets"
export const DATA_URL = "https://data.alpaca.markets"

export class AlpacaError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Alpaca's own message, verbatim (e.g. "cannot open no while yes is held for this market"). */
    readonly reason: string,
  ) {
    super(message)
    this.name = "AlpacaError"
  }
}

type Query = Record<string, string | number | boolean | undefined>
type RequestOptions = { method?: string; query?: Query; body?: unknown; retry?: boolean }

const MAX_ATTEMPTS = 4
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Exponential backoff with jitter, honoring Retry-After when Alpaca sends it. */
const backoffMs = (attempt: number, retryAfter: string | null) => {
  const header = retryAfter ? Number(retryAfter) * 1000 : NaN
  if (Number.isFinite(header) && header > 0) return Math.min(header, 10_000)
  return Math.min(500 * 2 ** (attempt - 1), 4_000) + Math.random() * 250
}

const unique = (symbols: string[]) => [...new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))]

const chunk = <T>(items: T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size))

export type AlpacaCredentials = { keyId: string; secret: string }

export type RestHealth = { ok: boolean; at: Date; error: string | null }

/** `GET /v1/event_contracts/snapshots` (undocumented, seen in the probe). */
export type EventSnapshot = {
  dailyBar?: EventBar
  prevDailyBar?: EventBar
  minuteBar?: EventBar
  latestQuote?: EventQuote
  latestTrade?: { p: string; s: string; t: string; tks?: string; x?: string }
}

export type ActivitiesQuery = { after?: string; until?: string; activity_types?: string; direction?: "asc" | "desc"; page_size?: number; page_token?: string }

export type BarTimeframe = "1Min" | "5Min" | "15Min" | "1Hour" | "1Day"

/** Whether a position is an event contract (the only class this bot trades or reads). */
export const isEventContract = (p: Pick<AlpacaPosition, "asset_class">) => p.asset_class === "event_contract"

/** Alpaca's event-contract quote as a Kalshi-style Yes quote (Alpaca's No side mirrors it). */
export const quoteFromAlpaca = (q: EventQuote | null | undefined, at = new Date()): (Quote & { no_bid: number | null; no_ask: number | null }) | null => {
  if (!q) return null
  const t = q.t ? new Date(q.t) : at
  return {
    yes_bid: kNum(q.ybp) || null,
    yes_ask: kNum(q.yap) || null,
    yes_bid_size: kNum(q.ybs),
    yes_ask_size: kNum(q.yas),
    no_bid: kNum(q.nbp) || null,
    no_ask: kNum(q.nap) || null,
    last: null,
    at: Number.isFinite(t.getTime()) ? t : at,
  }
}

/** What buying `outcome` costs on Alpaca's quote (its paper fills take the ask); null without a seller. */
export const alpacaBuyPrice = (q: ReturnType<typeof quoteFromAlpaca>, outcome: EventOutcome): number | null => {
  if (!q) return null
  const p = outcome === "yes" ? q.yes_ask : (q.no_ask ?? (q.yes_bid ? 1 - q.yes_bid : null))
  return p !== null && p > 0 && p < 1 ? Math.round(p * 10_000) / 10_000 : null
}

/** What selling `outcome` gets on Alpaca's quote (its paper fills take the bid); null without a buyer. */
export const alpacaSellPrice = (q: ReturnType<typeof quoteFromAlpaca>, outcome: EventOutcome): number | null => {
  if (!q) return null
  const p = outcome === "yes" ? q.yes_bid : (q.no_bid ?? (q.yes_ask ? 1 - q.yes_ask : null))
  return p !== null && p > 0 && p < 1 ? Math.round(p * 10_000) / 10_000 : null
}

export const createAlpaca = ({ keyId, secret }: AlpacaCredentials, onHealth?: (h: RestHealth) => void, { requestsPerMinute = 170 } = {}) => {
  // Alpaca allows 200 requests a minute per account (X-Ratelimit-Limit), trading and data alike: stay under it.
  const bucket = new TokenBucket(Math.max(10, Math.round(requestsPerMinute / 8)), requestsPerMinute / 60)
  let requests = 0

  /**
   * Network errors, rate limits (429) and 5xx responses are retried with backoff. GET/DELETE are
   * retried by default; POST only when the caller makes it safe (orders carry a unique
   * client_order_id, so a duplicate is detected instead of placed twice).
   */
  const request = async <T>(base: string, path: string, { method = "GET", query, body, retry }: RequestOptions = {}): Promise<T> => {
    const url = new URL(path, base)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value))
    }
    const canRetry = retry ?? method !== "POST"

    for (let attempt = 1; ; attempt++) {
      await bucket.take()
      requests += 1
      let res: Response
      try {
        res = await fetch(url, {
          method,
          headers: {
            "APCA-API-KEY-ID": keyId,
            "APCA-API-SECRET-KEY": secret,
            Accept: "application/json",
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(20_000),
        })
      } catch (error) {
        if (!canRetry || attempt >= MAX_ATTEMPTS) {
          onHealth?.({ ok: false, at: new Date(), error: `${method} ${path}: ${(error as Error).message}` })
          throw error
        }
        await sleep(backoffMs(attempt, null))
        continue
      }

      const text = await res.text()
      if (res.ok) {
        onHealth?.({ ok: true, at: new Date(), error: null })
        return (text ? JSON.parse(text) : undefined) as T
      }
      if (canRetry && RETRYABLE_STATUS.has(res.status) && attempt < MAX_ATTEMPTS) {
        await sleep(backoffMs(attempt, res.headers.get("retry-after")))
        continue
      }
      let message = text
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text
      } catch {}
      const error = new AlpacaError(res.status, `Alpaca ${method} ${path} failed (${res.status}): ${message}`, message)
      // 4xx answers (a rejected order, an unknown symbol) mean the API itself is working.
      onHealth?.({ ok: res.status < 500, at: new Date(), error: res.status >= 500 ? error.message : null })
      throw error
    }
  }

  const trading = <T>(path: string, opts?: RequestOptions) => request<T>(TRADING_URL, path, opts)
  const data = <T>(path: string, opts?: RequestOptions) => request<T>(DATA_URL, path, opts)

  /** Follows `next_page_token` (the event-contract endpoints' pagination) for up to `maxPages` pages. */
  const pages = async <T>(path: string, key: string, query: Query, maxPages = 40): Promise<T[]> => {
    const out: T[] = []
    let token: string | undefined
    for (let page = 0; page < maxPages; page++) {
      const res = await data<Record<string, unknown> & { next_page_token?: string | null }>(path, { query: { ...query, limit: 1_000, page_token: token } })
      out.push(...(((res?.[key] as T[] | null | undefined) ?? []) as T[]))
      if (!res?.next_page_token) break
      token = res.next_page_token
    }
    return out
  }

  const alpaca = {
    /** Requests sent since start (the heartbeat's pacing check). */
    get requests() {
      return requests
    },

    getAccount: () => trading<AlpacaAccount>("/v2/account"),
    getClock: () => trading<AlpacaClock>("/v2/clock"),

    /** The account's event-contract positions; anything else on the account is never this bot's. */
    getPositions: async () => (await trading<AlpacaPosition[]>("/v2/positions")).filter(isEventContract),

    listOrders: (query: { status?: "open" | "closed" | "all"; after?: string; until?: string; limit?: number; symbols?: string; direction?: "asc" | "desc"; nested?: boolean }) =>
      trading<AlpacaOrder[]>("/v2/orders", { query }),

    getOrder: (id: string) => trading<AlpacaOrder>(`/v2/orders/${encodeURIComponent(id)}`),

    getOrderByClientId: (clientOrderId: string) => trading<AlpacaOrder>("/v2/orders:by_client_order_id", { query: { client_order_id: clientOrderId } }),

    /**
     * Places an event-contract order (a limit, whole contracts, the side by `event_outcome`),
     * retrying transient failures. Every order gets a unique client_order_id, so if a retry is
     * rejected as a duplicate, the first attempt actually went through and that order is returned.
     */
    submitOrder: async (order: NewEventOrder): Promise<AlpacaOrder> => {
      const body = { ...order, client_order_id: order.client_order_id ?? `pmb-order-${randomUUID()}` }
      try {
        return await trading<AlpacaOrder>("/v2/orders", { method: "POST", body, retry: true })
      } catch (error) {
        if (error instanceof AlpacaError && error.status === 422 && /client.?order.?id/i.test(error.reason)) {
          return alpaca.getOrderByClientId(body.client_order_id)
        }
        throw error
      }
    },

    cancelOrder: (id: string) => trading<void>(`/v2/orders/${encodeURIComponent(id)}`, { method: "DELETE" }),

    /** Trade and non-trade activities (settlement payouts arrive as non-trade activities, up to 24 h late). */
    getActivities: (query: ActivitiesQuery = {}) => trading<AlpacaActivity[]>("/v2/account/activities", { query: { direction: "asc", page_size: 100, ...query } }),

    /** Equity history; event contracts trade around the clock, so the day is continuous. */
    getPortfolioHistory: (period: string, timeframe: string) =>
      trading<PortfolioHistory>("/v2/account/portfolio/history", { query: { period, timeframe, intraday_reporting: "continuous" } }),

    // ─── Event-contract market data ─────────────────────────────────────────

    /** Every series Alpaca lists (about 17,000 of Kalshi's; ~18 pages). */
    listSeries: () => pages<EventSeries>("/v1/event_contracts/series", "series", { exchanges: "kalshi" }),

    listEvents: (seriesSymbols: string[]) => pages<EventEvent>("/v1/event_contracts/events", "events", { series_symbols: unique(seriesSymbols).join(",") }, 10),

    /** The markets of some events (whether Alpaca lists a market and it is active). */
    listContracts: (eventSymbols: string[]) => pages<EventContract>("/v1/event_contracts/contracts", "contracts", { event_symbols: unique(eventSymbols).join(",") }, 10),

    /** Both sides' best bid and ask per market, 100 symbols a request. */
    latestQuotes: async (symbols: string[]): Promise<Record<string, EventQuote>> => {
      const result: Record<string, EventQuote> = {}
      for (const group of chunk(unique(symbols), 100)) {
        const res = await data<{ quotes: Record<string, EventQuote> | null }>("/v1/event_contracts/latest/quotes", { query: { symbols: group.join(","), exchange: "kalshi" } })
        Object.assign(result, res?.quotes ?? {})
      }
      return result
    },

    /** Latest quote and trade, minute bar, daily bar and previous daily bar per market. */
    snapshots: async (symbols: string[]): Promise<Record<string, EventSnapshot>> => {
      const result: Record<string, EventSnapshot> = {}
      for (const group of chunk(unique(symbols), 100)) {
        const res = await data<{ snapshots: Record<string, EventSnapshot> | null }>("/v1/event_contracts/snapshots", { query: { symbols: group.join(","), exchange: "kalshi" } })
        Object.assign(result, res?.snapshots ?? {})
      }
      return result
    },

    /** Bars (undocumented; `start` is required), following pagination. */
    bars: async (symbols: string[], timeframe: BarTimeframe, start: Date, end?: Date): Promise<Record<string, EventBar[]>> => {
      const result: Record<string, EventBar[]> = {}
      const list = unique(symbols)
      if (!list.length) return result
      let token: string | undefined
      for (let page = 0; page < 20; page++) {
        const res = await data<{ bars: Record<string, EventBar[]> | null; next_page_token?: string | null }>("/v1/event_contracts/bars", {
          query: { symbols: list.join(","), exchange: "kalshi", timeframe, start: start.toISOString(), end: end?.toISOString(), limit: 10_000, page_token: token },
        })
        for (const [symbol, bars] of Object.entries(res?.bars ?? {})) result[symbol] = [...(result[symbol] ?? []), ...bars]
        if (!res?.next_page_token) break
        token = res.next_page_token
      }
      return result
    },
  }
  return alpaca
}

export type Alpaca = ReturnType<typeof createAlpaca>
