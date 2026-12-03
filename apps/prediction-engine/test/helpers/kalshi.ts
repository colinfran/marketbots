import { type Book, type KalshiCandle, type KalshiEvent, type KalshiMarket, type KalshiSeries } from "@mb/prediction-core/kalshi"
import { vi } from "vitest"
import type { Kalshi } from "../../src/kalshi/client"
import { kalshiMarket, type MarketFields } from "./factories"

/**
 * An in-memory Kalshi: its markets (the open list, by ticker, settled), order books, candles, series
 * and events. `kalshi.client` is a `Kalshi` whose every method is a spy backed by this state.
 */

const clone = <T>(v: T): T => structuredClone(v)

export class FakeKalshi {
  readonly markets = new Map<string, KalshiMarket>()
  /** The open list's pages; null: one page of every open market. */
  pages: KalshiMarket[][] | null = null
  readonly books = new Map<string, Book>()
  readonly candleData = new Map<string, KalshiCandle[]>()
  seriesList: KalshiSeries[] = []
  events: KalshiEvent[] = []
  /** Settled markets by series (the calibration's). */
  readonly settledBySeries = new Map<string, KalshiMarket[]>()
  /** Errors thrown by the next open-market page reads, in order. */
  readonly pageErrors: Error[] = []
  readonly client: Kalshi

  constructor() {
    const fns = {
      openMarketPages: (async function* (this: FakeKalshi) {
        const error = this.pageErrors.shift()
        if (error) throw error
        for (const page of this.pages ?? [[...this.markets.values()].filter((m) => m.status === "active")]) yield clone(page)
      }).bind(this),
      marketsByTickers: async (tickers: string[]) => tickers.flatMap((t) => (this.markets.has(t) ? [clone(this.markets.get(t)!)] : [])),
      market: async (ticker: string) => clone(this.markets.get(ticker) ?? null),
      orderbook: async (ticker: string) => clone(this.books.get(ticker) ?? this.bookOf(ticker)),
      candles: async (_series: string, ticker: string, start: number, end: number) => clone((this.candleData.get(ticker) ?? []).filter((c) => c.end_period_ts >= start && c.end_period_ts <= end)),
      series: async () => clone(this.seriesList),
      openEventPages: (async function* (this: FakeKalshi) {
        yield clone(this.events)
      }).bind(this),
      event: async (eventTicker: string) => {
        const e = this.events.find((x) => x.event_ticker === eventTicker)
        return e ? { event: clone(e), markets: [...this.markets.values()].filter((m) => m.event_ticker === eventTicker).map(clone) } : null
      },
      settledMarkets: async (series: string) => clone(this.settledBySeries.get(series) ?? []),
    }
    this.client = Object.fromEntries(Object.entries(fns).map(([k, f]) => [k, vi.fn(f as (...a: unknown[]) => unknown)])) as unknown as Kalshi
    Object.defineProperty(this.client, "requests", { get: () => 0 })
  }

  /** Lists (or changes) a market. */
  setMarket(ticker: string, f: MarketFields = {}) {
    this.markets.set(ticker, kalshiMarket(ticker, f))
    return this.markets.get(ticker)!
  }

  /** Moves a market's touch. */
  setQuote(ticker: string, bid: number | null, ask: number | null) {
    const m = this.markets.get(ticker) ?? this.setMarket(ticker)
    m.yes_bid_dollars = bid === null ? "0.0000" : bid.toFixed(4)
    m.yes_ask_dollars = ask === null ? "1.0000" : ask.toFixed(4)
    return m
  }

  /** Settles a market: `result` yes or no, or a void with what a Yes contract paid. */
  settle(ticker: string, result: "yes" | "no" | "void", yesPayout?: number) {
    const m = this.markets.get(ticker)!
    m.status = "finalized"
    m.result = result === "void" ? "" : result
    m.settlement_value_dollars = (result === "yes" ? 1 : result === "no" ? 0 : (yesPayout ?? 0.5)).toFixed(4)
  }

  /** A book with plenty at the touch, from the market's quote. */
  private bookOf(ticker: string): Book {
    const m = this.markets.get(ticker)
    const bid = Number(m?.yes_bid_dollars ?? 0)
    const ask = Number(m?.yes_ask_dollars ?? 1)
    return { yes_bids: bid > 0 ? [{ price: bid, size: 10_000 }] : [], yes_asks: ask > 0 && ask < 1 ? [{ price: ask, size: 10_000 }] : [], at: new Date() }
  }
}

export const fakeKalshi = () => new FakeKalshi()
