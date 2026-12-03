import { TokenBucket } from "@mb/engine-kit/util/async"
import { type Book, bookFromKalshi, type KalshiCandle, type KalshiEvent, type KalshiMarket, type KalshiOrderbook, type KalshiSeries } from "@mb/prediction-core/kalshi"
import { DEFAULT_USER_AGENT } from "../util/http"

/**
 * Kalshi's public market data (no key): the open-market list, markets by ticker, order books,
 * candles, series and events, and settled markets with their results. The bot reads Kalshi for
 * discovery, prices, depth and history (docs/plans/PREDICTION.md §2); Alpaca only for the account,
 * the orders and its quote before each order.
 *
 * Kalshi's public rate limits aren't clearly published, so the client paces itself to 5 requests
 * a second (one token bucket for every caller: the universe, the watch set's quotes, settlement,
 * charts and the nightly calibration share it) and backs off on 429 and 5xx, honoring Retry-After.
 */

export const KALSHI_URL = "https://api.elections.kalshi.com/trade-api/v2"

export class KalshiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = "KalshiError"
  }
}

export type KalshiHealth = { ok: boolean; at: Date; error: string | null }

type Query = Record<string, string | number | boolean | undefined>

const MAX_ATTEMPTS = 6
const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504])
/** Tickers per `GET /markets?tickers=` request (the URL stays short and one page holds them all). */
export const TICKER_BATCH = 100
/** The open-market list's page size (Kalshi's maximum). */
const MARKET_PAGE = 1_000
/** The event list's page size (Kalshi's maximum). */
const EVENT_PAGE = 200

const chunk = <T>(items: T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size))

export type KalshiOptions = {
  baseUrl?: string
  /** Requests a second (default 5). */
  perSecond?: number
  userAgent?: string
  onHealth?: (h: KalshiHealth) => void
  /** Waits between retries (tests: instant). */
  sleep?: (ms: number) => Promise<void>
}

export const createKalshi = ({ baseUrl = KALSHI_URL, perSecond = 5, userAgent = DEFAULT_USER_AGENT, onHealth, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: KalshiOptions = {}) => {
  const bucket = new TokenBucket(Math.max(1, perSecond), perSecond)
  let requests = 0

  const backoff = (attempt: number, retryAfter: string | null) => {
    const header = retryAfter ? Number(retryAfter) * 1000 : NaN
    if (Number.isFinite(header) && header > 0) return Math.min(header, 30_000)
    return Math.min(1_000 * 2 ** (attempt - 1), 16_000) + Math.random() * 250
  }

  const get = async <T>(path: string, query: Query = {}, { allow404 = false } = {}): Promise<T | null> => {
    const url = new URL(`${baseUrl}${path}`)
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") url.searchParams.set(key, String(value))
    for (let attempt = 1; ; attempt++) {
      await bucket.take()
      requests += 1
      let res: Response
      try {
        res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": userAgent }, signal: AbortSignal.timeout(30_000) })
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS) {
          onHealth?.({ ok: false, at: new Date(), error: `GET ${path}: ${(error as Error).message}` })
          throw error
        }
        await sleep(backoff(attempt, null))
        continue
      }
      const text = await res.text()
      if (res.ok) {
        onHealth?.({ ok: true, at: new Date(), error: null })
        return (text ? JSON.parse(text) : null) as T
      }
      if (res.status === 404 && allow404) {
        onHealth?.({ ok: true, at: new Date(), error: null })
        return null
      }
      if (RETRYABLE.has(res.status) && attempt < MAX_ATTEMPTS) {
        await sleep(backoff(attempt, res.headers.get("retry-after")))
        continue
      }
      let message = text.slice(0, 300)
      try {
        const body = JSON.parse(text) as { error?: { message?: string }; message?: string }
        message = body.error?.message ?? body.message ?? message
      } catch {}
      const error = new KalshiError(res.status, `Kalshi GET ${path} failed (${res.status}): ${message}`)
      onHealth?.({ ok: res.status < 500 && res.status !== 429, at: new Date(), error: res.status >= 500 || res.status === 429 ? error.message : null })
      throw error
    }
  }

  const kalshi = {
    /** Requests sent since start. */
    get requests() {
      return requests
    },

    /**
     * Kalshi's open markets without combos (`mve_filter=exclude`), page by page (1,000 a page;
     * about 61 pages on 2026-12-02), so the caller never holds the whole list at once.
     */
    openMarketPages: async function* (maxPages = 200): AsyncGenerator<KalshiMarket[]> {
      let cursor: string | undefined
      for (let page = 0; page < maxPages; page++) {
        const res = await get<{ markets: KalshiMarket[] | null; cursor?: string | null }>("/markets", { status: "open", mve_filter: "exclude", limit: MARKET_PAGE, cursor })
        yield res?.markets ?? []
        if (!res?.cursor) return
        cursor = res.cursor
      }
    },

    /** The markets named, in batches of TICKER_BATCH (unknown tickers are simply missing). */
    marketsByTickers: async (tickers: string[]): Promise<KalshiMarket[]> => {
      const out: KalshiMarket[] = []
      for (const group of chunk([...new Set(tickers)], TICKER_BATCH)) {
        const res = await get<{ markets: KalshiMarket[] | null }>("/markets", { tickers: group.join(","), limit: group.length })
        out.push(...(res?.markets ?? []))
      }
      return out
    },

    market: async (ticker: string): Promise<KalshiMarket | null> => (await get<{ market: KalshiMarket }>(`/markets/${encodeURIComponent(ticker)}`, {}, { allow404: true }))?.market ?? null,

    /** The order book with both sides' bids and asks, best first. */
    orderbook: async (ticker: string, depth = 20): Promise<Book> => {
      const res = await get<KalshiOrderbook>(`/markets/${encodeURIComponent(ticker)}/orderbook`, { depth })
      return bookFromKalshi(res ?? { orderbook_fp: {} })
    },

    /** Candles of 1, 60 or 1,440 minutes between two instants (seconds since the epoch). */
    candles: async (series: string, ticker: string, startTs: number, endTs: number, periodMinutes: 1 | 60 | 1440): Promise<KalshiCandle[]> => {
      const res = await get<{ candlesticks: KalshiCandle[] | null }>(`/series/${encodeURIComponent(series)}/markets/${encodeURIComponent(ticker)}/candlesticks`, {
        start_ts: Math.floor(startTs),
        end_ts: Math.floor(endTs),
        period_interval: periodMinutes,
      })
      return res?.candlesticks ?? []
    },

    /** Every series (category, tags, title); one large answer, read once a day. */
    series: async (): Promise<KalshiSeries[]> => (await get<{ series: KalshiSeries[] | null }>("/series"))?.series ?? [],

    /** Open events (title, category), page by page. */
    openEventPages: async function* (maxPages = 100): AsyncGenerator<KalshiEvent[]> {
      let cursor: string | undefined
      for (let page = 0; page < maxPages; page++) {
        const res = await get<{ events: KalshiEvent[] | null; cursor?: string | null }>("/events", { status: "open", limit: EVENT_PAGE, cursor })
        yield res?.events ?? []
        if (!res?.cursor) return
        cursor = res.cursor
      }
    },

    event: async (eventTicker: string): Promise<{ event: KalshiEvent; markets: KalshiMarket[] } | null> =>
      get<{ event: KalshiEvent; markets: KalshiMarket[] }>(`/events/${encodeURIComponent(eventTicker)}`, {}, { allow404: true }),

    /** Settled markets of a series that closed after `minCloseTs` (seconds), up to `limit`. */
    settledMarkets: async (series: string, minCloseTs: number, limit = 1_000): Promise<KalshiMarket[]> =>
      (await get<{ markets: KalshiMarket[] | null }>("/markets", { status: "settled", series_ticker: series, min_close_ts: Math.floor(minCloseTs), limit }))?.markets ?? [],
  }
  return kalshi
}

export type Kalshi = ReturnType<typeof createKalshi>
