import { silentLogger } from "@mb/engine-kit/log"
import { makeTestBus } from "@mb/engine-kit/testing/bus"
import type { EngineStateDoc } from "@mb/prediction-core/db"
import { EPHEMERAL_EVENTS, type EngineEvent, type EventDataMap } from "@mb/prediction-core/events"
import type { MarketDoc } from "@mb/prediction-core/markets"
import { DEFAULT_SETTINGS, mergeSettings, type Settings, type SettingsPatch } from "@mb/prediction-core/settings"
import type { EngineContext } from "../../src/bot/context"
import { Execution, type ExecutionHooks } from "../../src/bot/execute"
import type { EventBus } from "../../src/bus/event-bus"
import type { Collections } from "../../src/db/mongo"
import { Quotes } from "../../src/market/quotes"
import { type FairValueModel, Universe } from "../../src/market/universe"
import { fakeBroker, type FakeBroker } from "./broker"
import { marketDoc, type MarketFields } from "./factories"
import { fakeKalshi, type FakeKalshi } from "./kalshi"

export type SentAlert = { level: string; title: string; message: string; path?: string; fields?: Record<string, unknown> }

/** A real event bus with the prediction bot's events on the test database (@mb/engine-kit/testing/bus). */
export const makeBus = (col: Collections): Promise<EventBus> => makeTestBus<EventDataMap>(col, EPHEMERAL_EVENTS)

export type WorldOptions = {
  patch?: SettingsPatch
  /** null: no Alpaca keys. */
  broker?: FakeBroker | null
  kalshi?: FakeKalshi
  models?: FairValueModel | null
  hooks?: ExecutionHooks
}

/**
 * A trading world for tests: the test database, the fake Alpaca broker and the fake Kalshi, a real
 * universe and watch set over them, real settings (optionally patched), a real event bus that
 * records every event, alerts captured instead of sent, and the execution path.
 */
export const makeWorld = async (col: Collections, o: WorldOptions = {}) => {
  const bus = await makeBus(col)
  const events: EngineEvent[] = []
  bus.subscribe((e) => events.push(e))
  const alerts: SentAlert[] = []
  // A deep copy, so a test can change settings without touching the shared defaults.
  const settings = { current: structuredClone(mergeSettings(DEFAULT_SETTINGS, o.patch ?? {})) as Settings, version: 1 }
  const state: { state: EngineStateDoc } = {
    state: { _id: "engine", status: "running", pause_reason: null, kill_switch: { engaged: false, reason: null, at: null, by: null, liquidate: false }, updated_at: new Date() },
  }
  const kalshi = o.kalshi ?? fakeKalshi()
  const broker = o.broker === undefined ? fakeBroker() : o.broker
  const watch = { held: [] as string[], ordered: [] as string[], watched: [] as string[] }
  const universe = new Universe({ kalshi: kalshi.client, alpacaSeries: null, col, bus, log: silentLogger, settings: () => settings.current, entitiesOf: () => [], models: o.models ?? null, tracked: () => [...watch.held, ...watch.ordered, ...watch.watched] })
  const quotes = new Quotes({ kalshi: kalshi.client, universe, col, bus, log: silentLogger, settings: () => settings.current, watch: () => watch })
  const cycleStates: string[] = []
  const ctx: EngineContext = {
    col,
    log: silentLogger,
    bus,
    alpaca: broker?.client ?? null,
    kalshi: kalshi.client,
    settings,
    state,
    alerts: {
      send: async (level, title, message, opts) => {
        alerts.push({ level, title, message, path: opts?.path, ...(opts?.fields ? { fields: opts.fields } : {}) })
      },
      success: async (title, message, opts) => {
        alerts.push({ level: "success", title, message, path: opts?.path, ...(opts?.fields ? { fields: opts.fields } : {}) })
      },
    },
    markets: universe,
    quotes,
    setCycleState: (s) => cycleStates.push(s),
    signal: new AbortController().signal,
  }
  /** Lists a market everywhere: on Kalshi, with Alpaca's quote, in the universe (memory and collection). */
  const market = async (ticker: string, f: MarketFields & Partial<MarketDoc> = {}) => {
    kalshi.setMarket(ticker, f)
    broker?.setQuote(ticker, f.bid === undefined ? 0.45 : f.bid, f.ask === undefined ? 0.47 : f.ask)
    const doc = marketDoc(ticker, f)
    universe.put(doc)
    await col.markets.replaceOne({ _id: doc._id }, doc, { upsert: true })
    return doc
  }
  /** Moves a market's touch on Kalshi, at Alpaca and in the universe's memory. */
  const move = (ticker: string, bid: number | null, ask: number | null) => {
    kalshi.setQuote(ticker, bid, ask)
    broker?.setQuote(ticker, bid, ask)
    universe.update(ticker, { yes_bid: bid, yes_ask: ask, quote_at: new Date() })
  }
  return { ctx, bus, events, alerts, settings, state, kalshi, broker, universe, quotes, watch, cycleStates, market, move, exec: new Execution(ctx, { immediateWaitMs: 0, ...o.hooks }) }
}

export type World = Awaited<ReturnType<typeof makeWorld>>

/** The events of one type, with their data typed. */
export const eventsOf = <T extends keyof EventDataMap>(events: EngineEvent[], type: T) => events.filter((e) => e.type === type).map((e) => e.data as EventDataMap[T])
