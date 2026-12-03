import type { Logger } from "@mb/engine-kit/log"
import type { EngineStateDoc } from "@mb/prediction-core/db"
import type { CycleState } from "@mb/prediction-core/events"
import type { Book } from "@mb/prediction-core/kalshi"
import type { MarketDoc, Quote } from "@mb/prediction-core/markets"
import type { Alerts } from "../alerts"
import type { Alpaca } from "../alpaca/client"
import type { EventBus } from "../bus/event-bus"
import type { Collections } from "../db/mongo"
import type { Kalshi } from "../kalshi/client"
import type { SettingsView } from "../state/stores"

/** The universe's markets as trading code reads them (src/market/universe.ts). */
export type MarketView = {
  get(ticker: string): MarketDoc | undefined
  /** Adds a market to memory (one read from Kalshi outside the universe). */
  put?(m: MarketDoc): void
}

/** The watch set's quotes and Kalshi's books (src/market/quotes.ts). */
export type QuoteView = {
  quote(ticker: string, maxAgeMs?: number): Quote | null
  fresh(ticker: string, maxAgeMs?: number): Promise<Quote | null>
  book(ticker: string, maxAgeMs?: number): Promise<Book>
}

/** Everything the execution path needs, passed explicitly so it's plain, testable functions. */
export type EngineContext = {
  col: Collections
  log: Logger
  bus: EventBus
  /** The bot's Alpaca paper account; null without its keys (everything runs but trading). */
  alpaca: Alpaca | null
  kalshi: Pick<Kalshi, "marketsByTickers" | "market" | "orderbook" | "candles" | "settledMarkets">
  settings: SettingsView
  /** Desired run state (running / paused / halted + kill switch). */
  state: { readonly state: EngineStateDoc }
  alerts: Pick<Alerts, "send" | "success">
  markets: MarketView
  quotes: QuoteView
  setCycleState: (state: CycleState, detail?: string) => void
  signal: AbortSignal
  now?: () => Date
}

/** The subset that order, settlement and maintenance code uses. */
export type TradingContext = Pick<EngineContext, "col" | "log" | "bus" | "alpaca" | "kalshi" | "settings" | "alerts" | "markets" | "quotes" | "now">

export const nowOf = (ctx: Pick<EngineContext, "now">) => (ctx.now ? ctx.now() : new Date())
