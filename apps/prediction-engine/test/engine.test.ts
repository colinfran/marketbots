import { randomUUID } from "node:crypto"
import { AiCallLog } from "@mb/engine-kit/ai/call-log"
import type { CommandView } from "@mb/engine-kit/commands"
import { silentLogger } from "@mb/engine-kit/log"
import type { CommandIntake } from "@mb/engine-kit/stream"
import type { Command } from "@mb/prediction-core/commands"
import type { AccountSnapshot, EngineStatusDoc } from "@mb/prediction-core/db"
import type { EngineEvent } from "@mb/prediction-core/events"
import type { MarketDoc } from "@mb/prediction-core/markets"
import { addDays, marketDay } from "@mb/prediction-core/time"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Alerts } from "../src/alerts"
import { dayStartKey, readDayStart } from "../src/bot/risk"
import type { EventBus } from "../src/bus/event-bus"
import type { Database } from "../src/db/mongo"
import { type AgentHost, type AgentLayer, Engine, type EngineModels } from "../src/engine"
import { loadEnv } from "../src/env"
import { Quotes } from "../src/market/quotes"
import { Universe } from "../src/market/universe"
import { EngineStateStore, loadSettings } from "../src/state/stores"
import type { StreamServer } from "../src/stream/server"
import type { Wire } from "../src/wire/wire"
import { fakeBroker, type FakeBroker } from "./helpers/broker"
import { makeBus } from "./helpers/ctx"
import { useTestDb } from "./helpers/db"
import { fairValue, OTHER, TICKER } from "./helpers/factories"
import { fakeKalshi, type FakeKalshi } from "./helpers/kalshi"

const db = useTestDb()
let broker: FakeBroker | null
let kalshi: FakeKalshi
let bus: EventBus
let engine: Engine
let events: EngineEvent[]
let host: AgentHost | null

// Generous: on the busy server a command or a beat can take several seconds. A real failure still times out.
const until = async (check: () => Promise<boolean> | boolean, ms = 15_000) => {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** Where the engine hands its commands to the stream server's endpoints, and its heartbeat. */
let intake: CommandIntake | null = null
let statusOf: (() => object | null) | null = null
const latestStatus = () => (statusOf?.() ?? null) as EngineStatusDoc | null

const FINAL = ["done", "failed", "rejected"]

/** Sends a command like the dashboard does (straight to the engine) and waits for its answer. */
const command = async (c: Command): Promise<CommandView> => {
  const id = randomUUID()
  const sent = intake!.submit(id, c, "owner")
  if (!sent.ok) throw new Error(sent.error)
  await until(() => FINAL.includes(intake!.status(id)?.status ?? ""))
  return intake!.status(id)!
}

/** A stand-in agent layer: records what the engine hands it. */
const agentStub = () => {
  const moves = vi.fn()
  const layer: AgentLayer = {
    agent: {
      on: true,
      current: null,
      start: async () => undefined,
      stop: () => undefined,
      watchedSymbols: () => [OTHER, "not a ticker"],
      ask: (q) => `asked: ${q}`,
      review: (symbols) => `reviewing ${symbols.join(", ") || "the book"}`,
      resumeEntries: async () => "resumed",
      entriesPaused: () => null,
      onItem: () => undefined,
      status: () => ({ level: "on", state: "idle", blocked: null, model: "m", episode: null, queue: [], episodes_today: 0, last_episode_at: null, last_error: null, last_error_at: null, watches: 1, tokens_per_s: null, account: null, breakers: [], entries_paused: null, pause: null }),
    },
    onCandidate: () => undefined,
    onReview: () => undefined,
    onMoves: moves,
  }
  return { layer, moves }
}

const boot = async ({ keys = true, agent = false }: { keys?: boolean; agent?: boolean } = {}) => {
  broker = keys ? fakeBroker() : null
  kalshi = fakeKalshi()
  for (const t of [TICKER, OTHER]) {
    kalshi.setMarket(t, { bid: 0.45, ask: 0.47 })
    broker?.setQuote(t, 0.45, 0.47)
  }
  kalshi.seriesList = [{ ticker: "KXNFLGAME", title: "NFL Game", category: "Sports", tags: ["Football"] }]
  bus = await makeBus(db.col)
  events = []
  host = null
  bus.subscribe((e) => events.push(e))
  const env = loadEnv({ MONGODB_URI: "mongodb://test", ...(keys ? { ALPACA_API_KEY: "k", ALPACA_SECRET_KEY: "s" } : {}), STREAM_TOKEN_SECRET: "x".repeat(40), ENGINE_INSTANCE: "test" })
  const settings = await loadSettings(db.col, env, silentLogger)
  const state = await EngineStateStore.load(db.col)
  let e: Engine | null = null
  const models: EngineModels = {
    want: vi.fn(),
    price: (m: MarketDoc) => (m._id === TICKER ? fairValue(0.5) : null),
    start: vi.fn(),
    stop: vi.fn(),
    explain: () => null,
    health: () => ({ espn: { state: "ok", last_ok_at: null, last_error: null } }),
  }
  const universe = new Universe({ kalshi: kalshi.client, col: db.col, bus, log: silentLogger, settings: () => settings.current, entitiesOf: (m) => [`team:nfl:${m.yes_sub_title!.toLowerCase()}`], models, tracked: () => e?.trackedTickers() ?? [], held: () => e?.held() ?? [] })
  const quotes = new Quotes({ kalshi: kalshi.client, universe, col: db.col, bus, log: silentLogger, settings: () => settings.current, watch: () => e?.watchSources() ?? { held: [], ordered: [], watched: [] } })
  const stub = agentStub()
  e = new Engine({
    env,
    log: silentLogger,
    db: { col: db.col } as Database,
    bus,
    settings,
    state,
    alpaca: broker?.client ?? null,
    kalshi: kalshi.client,
    tradeStream: keys ? { start: () => undefined, stop: () => undefined, health: { state: "connected", last_message_at: null, last_error: null } } : null,
    universe,
    quotes,
    models,
    calls: new AiCallLog(db.col, marketDay),
    alerts: new Alerts(db.col, bus, silentLogger, null, null),
    stream: { clientCount: 0, setCommands: (i: CommandIntake) => (intake = i), setStatus: (fn: () => object | null) => (statusOf = fn) } as unknown as StreamServer,
    // The news engine is covered by its own tests; here it only has to be present and inert.
    wire: {
      start: async () => undefined,
      stop: () => undefined,
      reconcile: () => undefined,
      onItem: () => undefined,
      markNotable: async () => [],
      healthy: () => false,
      health: () => ({ mode: "live", sources: [], items_last_hour: 0, triggers_today: 0 }),
    } as unknown as Wire,
    entities: { entitiesOfTicker: () => [], marketsOf: () => [] },
    createAgent: agent
      ? (h) => {
          host = h
          return stub.layer
        }
      : null,
  })
  engine = e
  await engine.start()
  return stub
}

afterEach(async () => {
  await engine.shutdown("test over")
  await bus.stop()
})

describe("Engine", () => {
  it("starts up, reports its health, reads the universe and copies the account for the website", async () => {
    await boot()
    await until(() => latestStatus() !== null && (latestStatus()?.kalshi.tradable ?? 0) > 0)
    const status = latestStatus()!
    expect(status).toMatchObject({
      status: "running",
      instance: "test",
      kill_switch: false,
      broker: { configured: true, trade_stream: { state: "ok" } },
      kalshi: { markets: 2, tradable: 2 },
      feeds: { espn: { state: "ok" } },
      ai: { enabled: false },
    })
    expect(engine.ready).toBe(true)
    const snap = (await db.col.cache.findOne({ _id: "alpaca:account" }))!.data as AccountSnapshot
    expect(snap).toMatchObject({ account: { cash: "10000" }, positions: [], held: [] })
    expect(await db.col.markets.countDocuments({ tradable: true })).toBe(2)
    expect(events.map((x) => x.type)).toEqual(expect.arrayContaining(["engine.started", "engine.status", "market.universe"]))
  })

  it("runs everything but trading without Alpaca keys, and says so", async () => {
    await boot({ keys: false })
    await until(() => (latestStatus()?.kalshi.tradable ?? 0) > 0)
    expect(latestStatus()!.broker).toMatchObject({ configured: false, rest: "unknown", trade_stream: { state: "disabled" }, last_error: "no Alpaca keys: everything runs but trading" })
    expect(await db.col.cache.findOne({ _id: "alpaca:account" })).toBeNull()
    expect(await db.col.notifications.findOne({ title: "No Alpaca keys" })).not.toBeNull()
    expect(await command({ type: "position.close", symbol: TICKER, outcome: "yes" })).toMatchObject({ status: "failed", error: "no Alpaca keys: nothing is held" })
    expect(await command({ type: "universe.refresh" })).toMatchObject({ status: "done", result: expect.stringMatching(/^2 tradable of 2 open markets/) })
  })

  it("pauses, resumes and applies settings from audited commands", async () => {
    await boot()
    expect(await command({ type: "pause", reason: "lunch" })).toMatchObject({ status: "done", result: expect.stringContaining("paused") })
    expect(engine.status).toBe("paused")
    expect(await command({ type: "resume" })).toMatchObject({ status: "done", result: "running" })
    expect(await command({ type: "settings.update", patch: { risk: { max_open_positions: 5 } }, expected_version: 1 })).toMatchObject({ status: "done", result: "1 setting updated (v2)" })
    expect((await db.col.settings.findOne({ _id: "current" }))!.settings.risk.max_open_positions).toBe(5)
    expect(await command({ type: "settings.update", patch: { risk: { kelly_fraction: 3 } }, expected_version: 2 })).toMatchObject({ status: "failed" })
    expect(await db.col.audit.countDocuments({ action: "settings.update" })).toBe(1)
  })

  it("closes a position for the owner, cancels an order and syncs with Alpaca", async () => {
    await boot()
    await until(() => engine.marketOf(TICKER) !== null)
    broker!.setPosition(TICKER, "yes", 50, 0.4)
    expect(await command({ type: "position.close", symbol: TICKER, outcome: "yes" })).toMatchObject({ status: "done", result: "sold 50 Yes at 45¢ (closed by the owner (owner))" })
    expect(await db.col.decisions.findOne({ action: "sell" })).toMatchObject({ decider: "owner", trigger_kind: "manual", status: "executed" })
    expect(await command({ type: "position.close", symbol: TICKER, outcome: "yes" })).toMatchObject({ status: "failed", error: "no Yes position on this market" })
    await broker!.client.submitOrder({ symbol: OTHER, qty: "5", side: "buy", type: "limit", limit_price: "0.10", time_in_force: "gtc", event_outcome: "yes", client_order_id: "pmb-agent-rest" })
    const resting = broker!.orders.at(-1)!
    expect(await command({ type: "broker.sync" })).toMatchObject({ status: "done", result: expect.stringMatching(/^synced: 2 orders, 0 positions/) })
    expect(await command({ type: "order.cancel", order_id: resting.id })).toMatchObject({ status: "done", result: `canceled buy 5 Yes ${OTHER}` })
    expect(resting.status).toBe("canceled")
  })

  it("records the New York day's start at its first account refresh, and the finished day's record after midnight", async () => {
    await boot()
    const today = marketDay()
    expect(await readDayStart(db.col, today)).toBe(10_000)
    const prev = addDays(today, -1)
    await db.col.cache.insertOne({ _id: dayStartKey(prev), data: { day: prev, equity: 9_500 }, fetched_at: new Date(), expires_at: new Date(Date.now() + 86_400_000) })
    const internals = engine as unknown as { statsDay: string; rollDay: (now: Date) => Promise<void> }
    internals.statsDay = prev
    await internals.rollDay(new Date())
    expect(await db.col.dailyStats.findOne({ _id: prev })).toMatchObject({ start_equity: 9_500, end_equity: 10_000, pnl: 500 })
    expect(internals.statsDay).toBe(today)
  })

  it("liquidates at the bid on a liquidating kill switch", async () => {
    await boot()
    broker!.setPosition(TICKER, "no", 20, 0.5)
    expect(await command({ type: "kill_switch.engage", reason: "test", liquidate: true })).toMatchObject({ status: "done", result: expect.stringContaining(`${TICKER} no: executed`) })
    expect(broker!.holdings.size).toBe(0)
    expect(engine.status).toBe("halted")
  })

  it("hands the agent layer its host, its moves and its controls; its watches join the watch set and the news engine's focus", async () => {
    const stub = await boot({ agent: true })
    expect(host).not.toBeNull()
    expect(host!.exec).toBe(engine.exec)
    expect(typeof host!.quotes.quote).toBe("function")
    await until(() => stub.moves.mock.calls.length > 0)
    broker!.setPosition(TICKER, "yes", 10, 0.4)
    await (engine as unknown as { refreshAccount: () => Promise<void> }).refreshAccount()
    expect(engine.watchSources()).toEqual({ held: [TICKER], ordered: [], watched: [OTHER] })
    await until(() => engine.marketOf(TICKER) !== null && engine.marketOf(OTHER) !== null)
    await (engine as unknown as { refreshUniverse: (f: boolean) => Promise<unknown> }).refreshUniverse(true)
    const symbols = engine.wireSymbols()
    expect(symbols.held).toEqual(["team:nfl:sea"])
    expect(symbols.focus).toEqual(["team:nfl:dal"])
    expect(symbols.universe).toEqual(expect.arrayContaining(["team:nfl:sea", "team:nfl:dal"]))
    expect(host!.held()).toEqual([expect.objectContaining({ symbol: TICKER, outcome: "yes", qty: 10 })])
    expect(await command({ type: "agent.ask", question: "why?" })).toMatchObject({ status: "done", result: "asked: why?" })
    expect(await command({ type: "agent.review", symbols: [TICKER] })).toMatchObject({ status: "done", result: `reviewing ${TICKER}` })
    expect(latestStatus()?.agent ?? (await until(() => !!latestStatus()?.agent), latestStatus()!.agent)).toMatchObject({ level: "on", watches: 1 })
  })
})
