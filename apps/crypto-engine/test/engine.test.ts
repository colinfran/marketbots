import { randomUUID } from "node:crypto"
import type { Command } from "@mb/crypto-core/commands"
import { BREAKER_HOLD_MS } from "@mb/core/db"
import { utcDay, type EngineStatusDoc } from "@mb/crypto-core/db"
import type { EngineEvent } from "@mb/crypto-core/events"
import { AiCallLog } from "@mb/engine-kit/ai/call-log"
import type { CommandView } from "@mb/engine-kit/commands"
import { createLogger, silentLogger } from "@mb/engine-kit/log"
import type { CommandIntake } from "@mb/engine-kit/stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Alerts } from "../src/alerts"
import type { EventBus } from "../src/bus/event-bus"
import type { Database } from "../src/db/mongo"
import { Engine } from "../src/engine"
import { loadEnv } from "../src/env"
import { Executor } from "../src/execution/executor"
import { PaperWalletExecution } from "../src/execution/paper-wallet"
import type { CandleCache } from "../src/market/candles"
import type { MarketHub } from "../src/market/hub"
import { Ledger } from "../src/portfolio/ledger"
import { EngineStateStore, loadSettings } from "../src/state/stores"
import type { StreamServer } from "../src/stream/server"
import type { KrakenRest } from "../src/venues/kraken/rest"
import type { Wire } from "../src/wire/wire"
import { useTestDb } from "./helpers/db"
import { fakeHub, FakeWallet, makeBus } from "./helpers/fakes"

const db = useTestDb()
let bus: EventBus
let engine: Engine
let events: EngineEvent[]
let lines: Record<string, unknown>[]

// Generous: on the busy trading server (backfills, the GPU) a command or a beat can take several
// seconds. A real failure still times out.
const until = async (check: () => Promise<boolean> | boolean, ms = 15_000) => {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error("timed out")
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** Where the engine hands its commands to the stream server's endpoints. */
let intake: CommandIntake | null = null

/** Where the engine hands its heartbeat's latest status to the stream server (GET /v1/status). */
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



type Internals = {
  /** Every 15 s: the books marked to market, and the drawdown halt engaged or lifted. */
  markAndMonitor: () => Promise<void>
  /** At startup: an earlier breaker's drop to the old shadow level becomes a pause on entries. */
  upgradeDemotion: () => Promise<void>
}
const internals = () => engine as unknown as Internals

beforeEach(async () => {
  bus = await makeBus(db.col)
  events = []
  lines = []
  bus.subscribe((e) => events.push(e))
  const env = loadEnv({ MONGODB_URI: "mongodb://test", STREAM_TOKEN_SECRET: "x".repeat(40), ENGINE_INSTANCE: "test" })
  const settings = await loadSettings(db.col, env, silentLogger)
  const state = await EngineStateStore.load(db.col)
  const calls = new AiCallLog(db.col, utcDay)
  const hub = fakeHub() as unknown as MarketHub
  const cli = new FakeWallet().cli()
  const ledger = new Ledger(db.col, bus)
  engine = new Engine({
    env,
    log: createLogger("info", {}, (line) => lines.push(JSON.parse(line))),
    db: { col: db.col } as Database,
    bus,
    settings,
    state,
    hub,
    rest: {} as KrakenRest,
    candles: {} as CandleCache,
    cli,
    ledger,
    executor: new Executor(db.col, ledger, new PaperWalletExecution(cli, hub), bus, silentLogger),
    calls,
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
  })
  await engine.start()
})

afterEach(async () => {
  vi.useRealTimers()
  await engine.shutdown("test over")
  await bus.stop()
})

describe("Engine", () => {
  it("starts up, reconciles with the paper wallet and reports its health", async () => {
    await until(() => latestStatus() !== null)
    const status = latestStatus()!
    expect(status).toMatchObject({ status: "running", instance: "test", kill_switch: false, paper_wallet: { ok: true, workspace: "test" }, reconciliation: { ok: true }, ai: { enabled: false } })
    // The dashboard reads fields by name, but the document keeps its field order.
    expect(Object.keys(status)).toEqual([
      "_id",
      "at",
      "instance",
      "version",
      "started_at",
      "status",
      "cycle_state",
      "current_task",
      "kill_switch",
      "ws_clients",
      "event_seq",
      "kraken",
      "paper_wallet",
      "symbols",
      "ai",
      "system",
      "reconciliation",
      "errors_last_hour",
      "wire",
      "agent",
    ])
    expect(engine.ready).toBe(true)
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["engine.started", "engine.status", "alert"]))
  })

  it("runs the agent by default, and says why it can't answer without the model server", async () => {
    expect((await db.col.settings.findOne({ _id: "current" }))!.settings.agent.level).toBe("on")
    expect(engine.agent.agent.status()).toMatchObject({ level: "on", state: "off", blocked: "no model server (LLM_URL not set)", pause: null })
    expect(await command({ type: "agent.ask", question: "What do you hold?" })).toMatchObject({ status: "failed", error: "the agent needs the model server (LLM_URL)" })
  })

  it("runs no timed cycles: Wake the agent goes to the agent", async () => {
    expect(await command({ type: "agent.review", symbols: ["BTC/USD"] })).toMatchObject({ status: "failed", error: "the agent needs the model server (LLM_URL)" })
    await until(() => latestStatus()?.agent?.level === "on")
    expect(latestStatus()).not.toHaveProperty("next_cycle_at")
  })

  it("turns an earlier breaker's drop to shadow into a pause on entries, which the owner lifts", async () => {
    const reason = "daily loss: the shadow book is down -3.01% today"
    expect(await command({ type: "settings.update", patch: { agent: { level: "off" } }, expected_version: 1 })).toMatchObject({ status: "done" })
    await (engine as unknown as { d: { state: EngineStateStore } }).d.state.update({ agent_demotion: { at: new Date(), reason } }, "test", "test")
    await internals().upgradeDemotion()
    expect((await db.col.settings.findOne({ _id: "current" }))!.settings.agent.level).toBe("on")
    expect(await db.col.engineState.findOne({ _id: "engine" })).toMatchObject({ agent_pause: { reason }, agent_demotion: null })
    // Audited just after the change.
    await until(async () => (await db.col.audit.findOne({ action: "agent.entries_paused" })) !== null)
    expect(await db.col.audit.findOne({ action: "agent.entries_paused" })).toMatchObject({ actor: "engine:migration" })
    expect(engine.agent.agent.entriesPaused()).toMatch(/^entries paused by a breaker until \d{4}-\d\d-\d\d \d\d:\d\d UTC \(or until the owner resumes them sooner\): daily loss: the shadow book is down -3\.01% today$/)

    expect(await command({ type: "agent.resume_entries" })).toMatchObject({ status: "done", result: expect.stringMatching(/^the agent's entries resumed/) })
    expect(await db.col.engineState.findOne({ _id: "engine" })).toMatchObject({ agent_pause: null, agent_promotion: { equity_usd: expect.any(Number) } })
    expect(engine.agent.agent.entriesPaused()).toBeNull()
    expect(await command({ type: "agent.resume_entries" })).toMatchObject({ status: "failed", error: "the agent's entries aren't paused" })
  })

  it("pauses, resumes and applies settings from audited commands", async () => {
    expect(await command({ type: "pause", reason: "lunch" })).toMatchObject({ status: "done", result: "paused: no new decisions or entries; stops and targets stay active" })
    expect(engine.status).toBe("paused")
    // In effect at once, saved just after.
    await until(async () => (await db.col.engineState.findOne({ _id: "engine" }))?.status === "paused")
    expect(await db.col.engineState.findOne({ _id: "engine" })).toMatchObject({ status: "paused", pause_reason: "lunch" })
    expect(await command({ type: "resume" })).toMatchObject({ status: "done", result: "running" })
    expect(engine.status).toBe("running")
    const updated = await command({ type: "settings.update", patch: { schedule: { trigger_move_atr: 2 } }, expected_version: 1 })
    expect(updated).toMatchObject({ status: "done", result: "1 setting updated (v2)" })
    expect((await db.col.settings.findOne({ _id: "current" }))!.settings.schedule.trigger_move_atr).toBe(2)
    expect(await command({ type: "settings.update", patch: { schedule: { trigger_move_atr: 2.5 } }, expected_version: 1 })).toMatchObject({ status: "failed", error: expect.stringContaining("reload and retry") })
    expect(await command({ type: "strategy.set_enabled", strategy: "trend", enabled: false })).toMatchObject({ status: "done", result: "trend disabled" })
    expect(await db.col.audit.countDocuments({ action: "settings.update" })).toBe(2)
    expect(events.filter((e) => e.type === "engine.status").map((e) => e.summary)).toEqual(["Engine running: startup complete", "Engine paused: lunch", "Engine running: resumed from the dashboard"])
  })

  it("halts with the kill switch and stays paused after release", async () => {
    expect(await command({ type: "kill_switch.engage", reason: "test", liquidate: false })).toMatchObject({ status: "done", result: "halted: no new orders; stops and targets stay active" })
    expect(engine.status).toBe("halted")
    expect(await command({ type: "resume" })).toMatchObject({ status: "failed", error: "the kill switch is engaged; release it first" })
    expect(await command({ type: "agent.review" })).toMatchObject({ status: "failed", error: "engine is halted" })
    expect(await command({ type: "kill_switch.release", confirm: "RELEASE" })).toMatchObject({ status: "done", result: "kill switch released; engine paused until you resume" })
    expect(engine.status).toBe("paused")
    expect(await command({ type: "kill_switch.engage", reason: "again", liquidate: true })).toMatchObject({ status: "done", result: "halted and liquidated: no positions" })
    expect(await db.col.notifications.countDocuments({ title: "Kill switch engaged" })).toBe(2)
  })

  it("lifts its own drawdown halt by itself 24 h after it tripped, the drawdown counting afresh from the equity then", async () => {
    const state = (engine as unknown as { d: { state: EngineStateStore } }).d.state
    const account = (await db.col.accounts.findOne({ _id: "kraken:paper" }))!
    // 30% below its peak: past the 25% limit, the engine halts itself.
    await db.col.accounts.updateOne({ _id: account._id }, { $set: { peak_equity_usd: account.equity_usd / 0.7 } })
    await internals().markAndMonitor()
    expect(engine.status).toBe("halted")
    expect(state.state.kill_switch).toMatchObject({ engaged: true, by: "engine", reason: "drawdown -30.00% reached the 25% limit" })
    // Within its 24 h it stays.
    await internals().markAndMonitor()
    expect(engine.status).toBe("halted")
    // Once they are up: released, trading resumes, and the peak is the equity now, so it doesn't trip again.
    await state.update({ kill_switch: { ...state.state.kill_switch, at: new Date(Date.now() - BREAKER_HOLD_MS) } }, "test", "test")
    await internals().markAndMonitor()
    expect(engine.status).toBe("running")
    expect(state.state).toMatchObject({ status: "running", kill_switch: { engaged: false, by: null } })
    const after = (await db.col.accounts.findOne({ _id: account._id }))!
    expect(after.peak_equity_usd).toBe(after.equity_usd)
    await internals().markAndMonitor()
    expect(engine.status).toBe("running")
    await until(async () => (await db.col.audit.findOne({ action: "kill_switch.release" })) !== null)
    expect(await db.col.audit.findOne({ action: "kill_switch.release" })).toMatchObject({ actor: "engine:breaker-expiry" })
    expect(await db.col.notifications.countDocuments({ title: "Kill switch released" })).toBe(1)

    // The owner's kill switch is the owner's to release.
    expect(await command({ type: "kill_switch.engage", reason: "mine", liquidate: false })).toMatchObject({ status: "done" })
    await state.update({ kill_switch: { ...state.state.kill_switch, at: new Date(Date.now() - 2 * BREAKER_HOLD_MS) } }, "test", "test")
    await internals().markAndMonitor()
    expect(engine.status).toBe("halted")
  })

  it("replays news items only if they exist", async () => {
    expect(await command({ type: "wire.replay", item_id: "missing-item" })).toMatchObject({ status: "failed", error: "no wire item with that id" })
  })

  it("records each command it ran, with its outcome, in the database and the audit log", async () => {
    const view = await command({ type: "pause", reason: "recorded" })
    expect(view).toMatchObject({ status: "done", result: "paused: no new decisions or entries; stops and targets stay active" })
    expect(engine.status).toBe("paused")
    await until(async () => (await db.col.audit.countDocuments({ target: view._id, action: "command.done" })) === 1)
    expect(await db.col.commands.findOne({ _id: view._id })).toMatchObject({ type: "pause", status: "done", created_by: "owner", processed_at: expect.any(Date) })
  })
})
