import { errorMessage, type Logger } from "@mb/engine-kit/log"
import type { Book, KalshiMarket } from "@mb/prediction-core/kalshi"
import { kNum } from "@mb/prediction-core/kalshi"
import { type MarketDoc, type Quote, round4, yesMid } from "@mb/prediction-core/markets"
import type { Settings } from "@mb/prediction-core/settings"
import type { AnyBulkWriteOperation } from "mongodb"
import type { EventBus } from "../bus/event-bus"
import type { Collections } from "../db/mongo"
import type { Kalshi } from "../kalshi/client"
import { kalshiResult, quoteOfKalshi } from "./markets"

/**
 * The watch set's quotes (docs/plans/PREDICTION.md §4.2): every 15 seconds, Kalshi's touch for the
 * markets that matter now, in batches of tickers (≤ 600 markets, ~6 requests): held markets, open
 * orders, the agent's watches, markets with a live model edge, then the universe's busiest. Each
 * poll updates the markets in memory and in the collection, streams `market.ticker`, builds each
 * market's 1-minute bar of the Yes midpoint for the history store, and returns the moves (the
 * agent's observers and the plans' exits read them).
 *
 * Order books are read on demand (execution's depth check, the agent's tools), cached a few seconds.
 */

/** A watched market's quote at this poll and the one before. */
export type QuoteMove = { ticker: string; quote: Quote; prev: Quote | null; mid: number | null; prevMid: number | null; status: string }

/** A closed 1-minute bar for the history store (@mb/history/bars). */
export type MinuteBar = { symbol: string; t: number; open: number; high: number; low: number; close: number; volume: number; source: string }

export type WatchSources = { held: string[]; ordered: string[]; watched: string[] }

export type QuotesDeps = {
  kalshi: Pick<Kalshi, "marketsByTickers" | "orderbook">
  universe: { get(ticker: string): MarketDoc | undefined; list(): MarketDoc[]; update(ticker: string, fields: Partial<MarketDoc>): void }
  col: Pick<Collections, "markets">
  bus: Pick<EventBus, "emit">
  log: Logger
  settings: () => Settings
  /** Held markets, markets with open orders, the agent's watches: always in the watch set. */
  watch: () => WatchSources
  /** The history store's bar writer (null without HISTORY_URL). */
  bars?: { add(bar: MinuteBar): void } | null
  now?: () => Date
}

/** The universe's busiest markets always watched. */
export const BUSIEST = 300
const MIN_MS = 60_000
const BOOK_TTL_MS = 5_000

type OpenBar = { t: number; open: number; high: number; low: number; close: number; volume: number }

export class Quotes {
  private readonly latest = new Map<string, Quote>()
  private readonly bars = new Map<string, OpenBar>()
  private readonly volumes = new Map<string, number>()
  private readonly books = new Map<string, { book: Book; at: number }>()
  private watching: string[] = []
  private readonly now: () => Date
  lastPollAt: Date | null = null

  constructor(private readonly d: QuotesDeps) {
    this.now = d.now ?? (() => new Date())
  }

  /** The markets polled at the last poll. */
  get watched(): readonly string[] {
    return this.watching
  }

  /** The watch set, most important first, capped at `universe.watch_size`. */
  watchSet(): string[] {
    const { held, ordered, watched } = this.d.watch()
    const markets = this.d.universe.list().filter((m) => m.tradable)
    const withEdge = markets
      .filter((m) => m.edge && m.edge.edge > 0)
      .sort((a, b) => b.edge!.edge - a.edge!.edge)
      .map((m) => m._id)
    const busiest = [...markets]
      .sort((a, b) => b.volume_24h - a.volume_24h)
      .slice(0, BUSIEST)
      .map((m) => m._id)
    return [...new Set([...held, ...ordered, ...watched, ...withEdge, ...busiest])].slice(0, this.d.settings().universe.watch_size)
  }

  /** A market's latest quote no older than `maxAgeMs`: the watch set's, else the universe's; null when neither is fresh. */
  quote(ticker: string, maxAgeMs = 60_000): Quote | null {
    const now = this.now().getTime()
    const q = this.latest.get(ticker)
    if (q && now - q.at.getTime() <= maxAgeMs) return q
    const m = this.d.universe.get(ticker)
    if (m?.quote_at && now - m.quote_at.getTime() <= maxAgeMs) return { yes_bid: m.yes_bid, yes_ask: m.yes_ask, yes_bid_size: m.yes_bid_size, yes_ask_size: m.yes_ask_size, last: m.last, at: m.quote_at }
    return null
  }

  /** A fresh quote (≤ `maxAgeMs`), read from Kalshi when the watch set has none. */
  async fresh(ticker: string, maxAgeMs = 30_000): Promise<Quote | null> {
    const cached = this.quote(ticker, maxAgeMs)
    if (cached) return cached
    const [k] = await this.d.kalshi.marketsByTickers([ticker])
    if (!k) return null
    this.apply(k, this.now(), [])
    return this.latest.get(ticker) ?? null
  }

  /** Kalshi's order book, at most a few seconds old. */
  async book(ticker: string, maxAgeMs = BOOK_TTL_MS): Promise<Book> {
    const now = this.now().getTime()
    const hit = this.books.get(ticker)
    if (hit && now - hit.at <= maxAgeMs) return hit.book
    const book = await this.d.kalshi.orderbook(ticker)
    this.books.set(ticker, { book, at: now })
    if (this.books.size > 500) for (const [t, b] of this.books) if (now - b.at > MIN_MS) this.books.delete(t)
    return book
  }

  /** One poll of the watch set. Returns the moves (every polled market, with its previous quote). */
  async poll(): Promise<QuoteMove[]> {
    const tickers = this.watchSet()
    this.watching = tickers
    const now = this.now()
    this.closeBars(now)
    if (!tickers.length) return []
    const markets = await this.d.kalshi.marketsByTickers(tickers)
    const writes: AnyBulkWriteOperation<MarketDoc>[] = []
    const moves = markets.map((k) => this.apply(k, now, writes))
    if (writes.length) await this.d.col.markets.bulkWrite(writes, { ordered: false }).catch((e) => this.d.log.warn("saving quotes failed", { error: errorMessage(e) }))
    this.lastPollAt = now
    return moves
  }

  private apply(k: KalshiMarket, now: Date, writes: AnyBulkWriteOperation<MarketDoc>[]): QuoteMove {
    const ticker = k.ticker
    const q = quoteOfKalshi(k, now)
    const doc = this.d.universe.get(ticker)
    const prev = this.latest.get(ticker) ?? (doc?.quote_at ? { yes_bid: doc.yes_bid, yes_ask: doc.yes_ask, yes_bid_size: doc.yes_bid_size, yes_ask_size: doc.yes_ask_size, last: doc.last, at: doc.quote_at } : null)
    this.latest.set(ticker, q)
    const mid = yesMid(q)
    const prevMid = prev ? yesMid(prev) : null
    const volume = kNum(k.volume_fp)
    if (mid !== null) this.addToBar(ticker, mid, volume, now)
    const result = kalshiResult(k)
    const fields: Partial<MarketDoc> = {
      yes_bid: q.yes_bid,
      yes_ask: q.yes_ask,
      yes_bid_size: q.yes_bid_size,
      yes_ask_size: q.yes_ask_size,
      last: q.last,
      volume_24h: kNum(k.volume_24h_fp) ?? doc?.volume_24h ?? 0,
      open_interest: kNum(k.open_interest_fp) ?? doc?.open_interest ?? 0,
      status: k.status,
      quote_at: now,
      ...(result && !doc?.result ? { result: { value: result.value, at: now } } : {}),
    }
    this.d.universe.update(ticker, fields)
    const changed = !prev || prev.yes_bid !== q.yes_bid || prev.yes_ask !== q.yes_ask || prev.last !== q.last
    if (changed || (doc && doc.status !== k.status) || fields.result) writes.push({ updateOne: { filter: { _id: ticker }, update: { $set: fields } } })
    if (changed && mid !== null) {
      const ref = doc?.previous ?? null
      this.d.bus.emit(
        "market.ticker",
        { symbol: ticker, price: mid, bid: q.yes_bid, ask: q.yes_ask, change: ref !== null ? round4(mid - ref) : null },
        { summary: `${ticker} ${Math.round(mid * 100)}%`, level: "debug", instrument: ticker },
      )
    }
    return { ticker, quote: q, prev, mid, prevMid, status: k.status }
  }

  private addToBar(ticker: string, mid: number, volume: number | null, now: Date) {
    const t = Math.floor(now.getTime() / MIN_MS) * MIN_MS
    const lastVolume = this.volumes.get(ticker)
    const traded = volume !== null && lastVolume !== undefined ? Math.max(0, volume - lastVolume) : 0
    if (volume !== null) this.volumes.set(ticker, volume)
    const bar = this.bars.get(ticker)
    if (bar && bar.t === t) {
      bar.high = Math.max(bar.high, mid)
      bar.low = Math.min(bar.low, mid)
      bar.close = mid
      bar.volume += traded
      return
    }
    if (bar) this.emitBar(ticker, bar)
    this.bars.set(ticker, { t, open: mid, high: mid, low: mid, close: mid, volume: traded })
  }

  /** Closes every bar of a minute that has ended (markets that dropped out of the watch set too). */
  private closeBars(now: Date) {
    const t = Math.floor(now.getTime() / MIN_MS) * MIN_MS
    for (const [ticker, bar] of this.bars) {
      if (bar.t >= t) continue
      this.emitBar(ticker, bar)
      this.bars.delete(ticker)
    }
  }

  private emitBar(ticker: string, bar: OpenBar) {
    this.d.bars?.add({ symbol: ticker, t: bar.t, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: Math.round(bar.volume * 100) / 100, source: "kalshi" })
  }

  /** Closes every open bar (shutdown). */
  flush() {
    for (const [ticker, bar] of this.bars) this.emitBar(ticker, bar)
    this.bars.clear()
  }
}
