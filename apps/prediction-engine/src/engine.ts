import type { AiCallLog } from "@mb/engine-kit/ai/call-log"
import type { ModelCalls } from "@mb/engine-kit/ai/monitor"
import { ControlPlane, type ControlWording } from "@mb/engine-kit/control/plane"
import { StatusReporter } from "@mb/engine-kit/control/status"
import { errorMessage, type Logger } from "@mb/engine-kit/log"
import { every, withTimeout } from "@mb/engine-kit/util/async"
import type { AgentStatus } from "@mb/core/agent"
import type { HistoryStore } from "@mb/history/store"
import type { AlpacaAccount, AlpacaPosition, TradeUpdate } from "@mb/prediction-core/alpaca"
import type { Command } from "@mb/prediction-core/commands"
import type { CommandDoc, EngineStatusDoc, FeedHealth, HeldPosition, HistoryRangeKey, PositionPlanDoc } from "@mb/prediction-core/db"
import type { CycleState, EngineRunStatus } from "@mb/prediction-core/events"
import type { Book } from "@mb/prediction-core/kalshi"
import { MARKET_TICKER_PATTERN, type MarketDoc, type Quote } from "@mb/prediction-core/markets"
import { roundTo } from "@mb/prediction-core/math"
import type { CalibrationTable } from "@mb/prediction-core/models"
import { addDays, marketClock, marketDay } from "@mb/prediction-core/time"
import type { WireCategory, WireItemDoc } from "@mb/prediction-core/wire"
import { coverageGaps } from "@mb/wire/calendar"
import type { LocalResearch } from "@mb/wire/research/local"
import type { Candidate } from "@mb/wire/trigger"
import type { Alerts } from "./alerts"
import type { Alpaca, RestHealth } from "./alpaca/client"
import { streamFeedHealth, type TradeStream } from "./alpaca/trade-stream"
import { buildCalibration } from "./bot/calibration"
import type { EngineContext } from "./bot/context"
import { EdgeCore, type ReviewCandidate } from "./bot/core"
import { recordDailyStats } from "./bot/daily-stats"
import { Execution } from "./bot/execute"
import { checkPlanExits, maintain, type MaintenanceState } from "./bot/maintenance"
import { syncOrders, TERMINAL } from "./bot/orders"
import { dayStartEquity, pendingPayouts, positionOutcome, readDayStart } from "./bot/risk"
import { CALIBRATION_KEY, chartTickers, heldPositions, refreshCharts, refreshHistory, writeAccountSnapshot, writeCalibration } from "./bot/site-data"
import { handleTradeUpdate } from "./bot/trade-updates"
import type { EventBus } from "./bus/event-bus"
import { CommandProcessor } from "./commands/processor"
import type { Database } from "./db/mongo"
import type { Env } from "./env"
import type { Kalshi, KalshiHealth } from "./kalshi/client"
import type { QuoteMove, Quotes } from "./market/quotes"
import type { FairValueModel, Universe } from "./market/universe"
import type { EngineStateStore, SettingsStore } from "./state/stores"
import type { StreamServer } from "./stream/server"
import { predictionRules, WirePolicy } from "./wire/policy"
import type { Wire } from "./wire/wire"

export const ENGINE_VERSION = "0.1.0"

/** The prediction bot's words in the shared control results (@mb/engine-kit/control/plane). */
const WORDING: ControlWording = {
  paused: "paused: no new entries; exits, take-profits, stops and settlement carry on",
  halted: "halted: no new entries; exits, take-profits, stops and settlement carry on",
}

/** The models (src/models): the universe's and the core's fair values, their feeds, and what they know for the agent. */
export type EngineModels = FairValueModel & {
  start(): void
  stop(): void
  explain(m: MarketDoc): string | null
  health(): Record<string, FeedHealth>
  /** Whether a sports market's game has started (null: unknown); used when present. */
  inPlay?(m: MarketDoc): boolean | null
}

/** The broker's account and positions at the last refresh (every 15 s). */
export type BrokerSnapshot = { account: AlpacaAccount; positions: AlpacaPosition[]; at: Date }

// ─── The agent layer's hook ────────────────────────────────────────────────
//
// The agent (src/agent, later: prompt, tools, observations, execution adapter) is built from what
// the engine hands it (`AgentHost`) by `createPredictionAgent(host)`, wired in main.ts as
// `createAgent`. Without it the engine runs everything but the agent.

/** What the engine hands the agent layer. */
export type AgentHost = {
  ctx: EngineContext
  /** The one execution path: enter, exit, adjustExits, hold (src/bot/execute.ts). */
  exec: Execution
  /** The universe in memory: `get(ticker)`, `list()`. */
  universe: Universe
  /** The watch set's quotes and Kalshi's books: `quote(ticker)`, `fresh(ticker)`, `book(ticker)`. */
  quotes: Quotes
  models: EngineModels | null
  core: EdgeCore
  kalshi: Kalshi
  history: HistoryStore<WireCategory> | null
  calls: AiCallLog
  /** The live model feed. */
  feed?: ModelCalls
  research: LocalResearch | null
  llmUrl: string | null
  /** The account and positions as the engine last read them (no broker call). */
  snapshot: () => BrokerSnapshot | null
  /** Held positions joined with their markets, plans and quotes. */
  held: () => HeldPosition[]
  /** The entity keys a market names (the news engine's symbols). */
  entitiesOf: (ticker: string) => string[]
  /** The markets an entity names. */
  marketsOf: (entity: string) => string[]
  /** The nightly calibration table (null before the first). */
  calibration: () => Promise<CalibrationTable | null>
  /** A breaker's pause on new entries, kept in the engine's state. */
  pause: { get: () => { at: Date; reason: string } | null; set: (p: { at: Date; reason: string } | null, by: string) => Promise<void> }
  /** When the agent was last turned on or its entries resumed, kept in the engine's state. */
  promotion: {
    get: () => { at: Date; equity_usd: number; peak_usd?: number } | null
    set: (p: { at: Date; equity_usd: number; peak_usd?: number }) => Promise<void>
    peak: (p: { at: Date; equity_usd: number; peak_usd?: number }) => Promise<void>
  }
}

/** What the agent layer gives back: the shared runtime (@mb/agent/runtime's Agent) and its observers. */
export type AgentLayer = {
  agent: {
    readonly on: boolean
    current: Promise<void> | null
    start(): Promise<void>
    stop(): void
    /** The tickers its watches name (always in the watch set). */
    watchedSymbols(): string[]
    ask(question: string, by: string): string
    review(symbols: string[], by: string): string
    resumeEntries(by: string): Promise<string>
    entriesPaused(): string | null
    onItem(item: Pick<WireItemDoc, "_id" | "symbols" | "severity" | "title">): void
    status(): AgentStatus
  }
  /** A news trigger's candidate (the wire policy's observe hook). */
  onCandidate(item: WireItemDoc, c: Candidate): void
  /** A model edge the core won't take alone. */
  onReview(c: ReviewCandidate): void
  /** Every watch-set poll: each market's quote and the one before (held markets' moves wake it). */
  onMoves(moves: QuoteMove[]): void
}

export type AgentFactory = (host: AgentHost) => AgentLayer

export type EngineDeps = {
  env: Env
  log: Logger
  db: Database
  bus: EventBus
  settings: SettingsStore
  state: EngineStateStore
  /** The bot's paper account; null without its keys (everything runs but trading). */
  alpaca: Alpaca | null
  kalshi: Kalshi
  /** Alpaca's trade_updates (null without keys). */
  tradeStream: Pick<TradeStream, "start" | "stop" | "health"> | null
  universe: Universe
  quotes: Quotes
  models: EngineModels | null
  calls: AiCallLog
  alerts: Alerts
  stream: StreamServer
  wire: Wire
  /** The news engine's entity index (src/wire/entities.ts). */
  entities: { entitiesOfTicker(ticker: string): string[]; marketsOf(entity: string): string[] } | null
  /** The history store; absent or null while HISTORY_URL is unset. */
  history?: HistoryStore<WireCategory> | null
  /** The live model feed. */
  feed?: ModelCalls
  /** The agent's web research; null without the search service. */
  research?: LocalResearch | null
  /** The agent layer (src/agent): `createPredictionAgent`. Absent: no agent. */
  createAgent?: AgentFactory | null
}

const SEC = 1_000
const MIN = 60_000
const HOUR = 60 * MIN

/**
 * The always-on engine. Owns the run state and every periodic job (docs/plans/PREDICTION.md §4.2):
 *
 *   every 10 s     heartbeat (the dashboard's GET /v1/status)
 *   every 15 s     the account and event-contract positions from Alpaca → cache; marks; the day's loss
 *   every 15 s     the watch set's quotes from Kalshi → moves for the agent; the plans' exits
 *   every 60 s     maintenance: order sync, stale orders, settlements, reconciliation; the day's record after NY midnight
 *   every 60 s     the edge core (./bot/core), never while an agent episode runs
 *   every refresh  the universe from Kalshi's open markets (universe.refresh_minutes); Alpaca's series daily
 *   periodic       equity history and charts for the website; the nightly calibration table
 *   continuous     the models' feeds (src/models), the news engine (src/wire), the history store's jobs
 *   every 1 s      the agent (src/agent, once wired)
 *
 * Without the Alpaca keys every job runs except those that need the account: the universe, quotes,
 * models, news, history and the dashboard's markets; the heartbeat says `broker.configured: false`.
 */
export class Engine {
  cycleState: CycleState = "idle"
  currentTask: string | null = null
  readonly ctx: EngineContext
  readonly exec: Execution
  readonly core: EdgeCore
  readonly control: ControlPlane<EngineRunStatus, WireItemDoc>
  readonly policy: WirePolicy
  /** The agent layer, when wired (src/agent). */
  readonly agent: AgentLayer | null

  private readonly abort = new AbortController()
  private stops: (() => void)[] = []
  private readonly commands: CommandProcessor
  private readonly reporter: StatusReporter<EngineStatusDoc>
  private rest: { state: "ok" | "degraded" | "down" | "unknown"; last_ok_at: Date | null; last_error: string | null; failures: number } = { state: "unknown", last_ok_at: null, last_error: null, failures: 0 }
  private kalshiRest: { state: FeedHealth["state"]; last_ok_at: Date | null; last_error: string | null; failures: number } = { state: "unknown", last_ok_at: null, last_error: null, failures: 0 }
  private snapshot: BrokerSnapshot | null = null
  private heldTickers: string[] = []
  private orderedTickers: string[] = []
  private readonly maintenance: MaintenanceState = { lastReconcile: 0, lastFillCheck: null }
  /** The New York day this process last rolled over to (the day's record), and last saw in an account refresh (its start). */
  private statsDay: string | null = null
  private seenDay: string | null = null
  private lossAlertDay: string | null = null
  private lastHistory: Record<"intraday" | "long", number> = { intraday: 0, long: 0 }
  private lastCharts: Record<"held" | "all", number> = { held: 0, all: 0 }
  private lastSummaryAt = 0
  private lastUniverseAt = 0
  private chartList: string[] = []
  private calibrating = false
  private accountRefresh: NodeJS.Timeout | null = null
  private universeEntities: { at: number; list: string[] } = { at: -1, list: [] }

  constructor(private readonly d: EngineDeps) {
    this.ctx = {
      col: d.db.col,
      log: d.log,
      bus: d.bus,
      alpaca: d.alpaca,
      kalshi: d.kalshi,
      settings: d.settings,
      state: d.state,
      alerts: d.alerts,
      markets: d.universe,
      quotes: d.quotes,
      setCycleState: (state, detail) => {
        this.cycleState = state
        this.currentTask = detail ?? null
      },
      signal: this.abort.signal,
    }
    this.exec = new Execution(this.ctx, {
      entriesPaused: () => (d.state.state.agent_pause ? `entries paused by a breaker until the owner resumes them: ${d.state.state.agent_pause.reason}` : null),
      inPlay: (m) => d.models?.inPlay?.(m) ?? null,
      onFill: () => this.scheduleAccountRefresh(),
    })
    this.core = new EdgeCore(this.ctx, {
      models: d.models,
      exec: this.exec,
      universe: d.universe,
      busy: () => !!this.agent?.agent.current,
      onReview: (c) => this.agent?.onReview(c),
    })
    // ─── The agent layer (src/agent): createPredictionAgent(host), wired in main.ts ───
    this.agent = d.createAgent ? d.createAgent(this.agentHost()) : null
    this.commands = new CommandProcessor(d.db.col, d.bus, d.log.child({ component: "commands" }), (c, doc) => this.handleCommand(c, doc))
    d.stream.setCommands(this.commands)
    this.policy = new WirePolicy({
      col: d.db.col,
      bus: d.bus,
      log: d.log.child({ component: "wire-policy" }),
      settings: () => d.settings.current,
      rules: predictionRules,
      engine: () => ({ running: d.state.state.status === "running", killSwitch: d.state.state.kill_switch.engaged }),
      held: () => this.wireSymbols().held,
      universe: () => this.wireSymbols().universe,
      // The agent has already seen the trigger's candidate (observe).
      request: () => "agent",
      markNotable: (ids, reason) => d.wire.markNotable(ids, reason),
      // No emergency action on news (a position can't lose more than it cost): the agent reviews.
      alert: (title, message) => d.alerts.send("warning", title, message, { path: "/news" }),
      observe: (item, c) => this.agent?.onCandidate(item, c),
    })
    this.control = new ControlPlane<EngineRunStatus, WireItemDoc>({
      col: d.db.col,
      bus: d.bus,
      state: d.state,
      settings: d.settings,
      alerts: d.alerts,
      policy: this.policy,
      liquidate: () => this.liquidate("kill switch"),
      wording: WORDING,
      agent: this.agent?.agent ?? null,
    })
    this.reporter = new StatusReporter<EngineStatusDoc>({
      col: d.db.col,
      bus: d.bus,
      calls: d.calls,
      ai: { available: !!d.env.LLM_URL },
      state: d.state,
      stream: d.stream,
      wire: d.wire,
      policy: this.policy,
      instance: d.env.ENGINE_INSTANCE,
      version: ENGINE_VERSION,
      run: () => ({ status: this.status, cycle_state: this.cycleState, current_task: this.currentTask }),
      doc: (p) => ({
        ...p.run,
        ...p.live,
        broker: {
          rest: d.alpaca ? this.rest.state : "unknown",
          configured: d.alpaca !== null,
          last_ok_at: this.rest.last_ok_at,
          last_error: d.alpaca ? this.rest.last_error : "no Alpaca keys: everything runs but trading",
          trade_stream: streamFeedHealth(d.tradeStream?.health ?? null),
        },
        kalshi: {
          state: this.kalshiRest.state === "ok" ? d.universe.health().state : this.kalshiRest.state,
          last_ok_at: this.kalshiRest.last_ok_at,
          last_error: this.kalshiRest.last_error ?? d.universe.stats.last_error,
          markets: d.universe.stats.markets,
          tradable: d.universe.stats.tradable,
          watched: d.quotes.watched.length,
          last_universe_at: d.universe.stats.last_universe_at,
        },
        feeds: d.models?.health() ?? {},
        ...p.usage,
        ...p.health,
        ...(d.history ? { history: d.history.status() } : {}),
        ...(this.agent ? { agent: this.agent.agent.status() } : {}),
      }),
    })
    d.stream.setStatus(() => this.reporter.latest)
    d.wire.onItem((e) => this.policy.onItem(e))
    // News watches fire on fresh items only: a source's first poll after a restart is old news.
    d.wire.onItem((e) => (e.backfill ? undefined : this.agent?.agent.onItem(e.item)))
  }

  /** The run status (owned by the control plane). */
  get status() {
    return this.control.status
  }

  get ready() {
    return this.control.ready
  }

  // ─── What the agent layer and the other parts read ───────────────────────

  private agentHost(): AgentHost {
    const { d } = this
    return {
      ctx: this.ctx,
      exec: this.exec,
      universe: d.universe,
      quotes: d.quotes,
      models: d.models,
      core: this.core,
      kalshi: d.kalshi,
      history: d.history ?? null,
      calls: d.calls,
      feed: d.feed,
      research: d.research ?? null,
      llmUrl: d.env.LLM_URL ?? null,
      snapshot: () => this.snapshot,
      held: () => this.heldPositions(),
      entitiesOf: (ticker) => this.entitiesOf(ticker),
      marketsOf: (entity) => d.entities?.marketsOf(entity) ?? [],
      calibration: async () => ((await d.db.col.cache.findOne({ _id: CALIBRATION_KEY }))?.data ?? null) as CalibrationTable | null,
      pause: {
        get: () => d.state.state.agent_pause ?? null,
        // A breaker's pause takes effect before it is saved; resuming is saved first.
        set: (p, by) => d.state.update({ agent_pause: p }, by, p ? "agent.entries_paused" : "agent.entries_resumed", {}, { first: p ? "memory" : "save" }),
      },
      promotion: {
        get: () => d.state.state.agent_promotion ?? null,
        set: (p) => d.state.update({ agent_promotion: p }, "engine", "agent.promoted", {}),
        peak: (p) => d.state.update({ agent_promotion: p }, "engine", "agent.new_peak", {}),
      },
    }
  }

  /** A market in the universe (memory), or null. */
  marketOf(ticker: string): MarketDoc | null {
    return this.d.universe.get(ticker) ?? null
  }

  /** A market's latest quote (the watch set's, else the universe's), at most `maxAgeMs` old. */
  quote(ticker: string, maxAgeMs?: number): Quote | null {
    return this.d.quotes.quote(ticker, maxAgeMs)
  }

  /** Kalshi's order book for a market (cached a few seconds). */
  book(ticker: string): Promise<Book> {
    return this.d.quotes.book(ticker)
  }

  /** Held positions joined with their markets, plans and quotes, from the last account refresh. */
  heldPositions(): HeldPosition[] {
    const snap = this.snapshot
    if (!snap) return []
    return heldPositions(snap.positions, this.plansCache, (s) => this.d.universe.get(s), (s) => this.d.quotes.quote(s, 5 * MIN))
  }

  /** The plans at the last account refresh (the held positions' view). */
  private plansCache: PositionPlanDoc[] = []

  private entitiesOf(ticker: string): string[] {
    return this.d.universe.get(ticker)?.entities ?? this.d.entities?.entitiesOfTicker(ticker) ?? []
  }

  /** The agent's watched tickers (only real market tickers). */
  private watchedTickers(): string[] {
    return (this.agent?.agent.watchedSymbols() ?? []).filter((s) => MARKET_TICKER_PATTERN.test(s))
  }

  /** What the watch set always polls: held markets, open orders, the agent's watches. */
  watchSources() {
    return { held: this.heldTickers, ordered: this.orderedTickers, watched: this.watchedTickers() }
  }

  /** Markets the universe keeps whatever its filters say. */
  trackedTickers(): string[] {
    const w = this.watchSources()
    return [...new Set([...w.held, ...w.ordered, ...w.watched])]
  }

  /** The tickers the bot holds. */
  held(): string[] {
    return this.heldTickers
  }

  /**
   * Symbol sets the news engine tags and ranks items against: entity keys (`team:nfl:kc`,
   * `asset:btc`…), not tickers. Held: the entities of held markets; focus: of the agent's watches;
   * universe: of every market in the universe.
   */
  wireSymbols() {
    const at = this.d.universe.stats.last_universe_at?.getTime() ?? 0
    if (this.universeEntities.at !== at) this.universeEntities = { at, list: [...new Set(this.d.universe.list().flatMap((m) => m.entities))] }
    const held = [...new Set(this.heldTickers.flatMap((t) => this.entitiesOf(t)))]
    const focus = [...new Set(this.watchedTickers().flatMap((t) => this.entitiesOf(t)))]
    return { universe: [...new Set([...this.universeEntities.list, ...held, ...focus])], held, focus }
  }

  /** Markets worth history bars from Kalshi's candles: what's held and recently traded. */
  backfillMarkets() {
    return this.chartList.map((ticker) => {
      const m = this.d.universe.get(ticker)
      return { ticker, series: m?.series_ticker ?? ticker.split("-")[0]!, open_time: m?.open_time ?? null }
    })
  }

  // ─── Health ──────────────────────────────────────────────────────────────

  /** Called by the Alpaca REST client after every request. */
  onRestHealth(h: RestHealth) {
    if (h.ok) this.rest = { state: "ok", last_ok_at: h.at, last_error: null, failures: 0 }
    else {
      const failures = this.rest.failures + 1
      this.rest = { ...this.rest, state: failures >= 3 ? "down" : "degraded", last_error: h.error, failures }
    }
  }

  /** Called by the Kalshi client after every request. */
  onKalshiHealth(h: KalshiHealth) {
    if (h.ok) this.kalshiRest = { state: "ok", last_ok_at: h.at, last_error: null, failures: 0 }
    else {
      const failures = this.kalshiRest.failures + 1
      this.kalshiRest = { ...this.kalshiRest, state: failures >= 3 ? "down" : "degraded", last_error: h.error, failures }
    }
  }

  onTradeUpdate(update: TradeUpdate) {
    void handleTradeUpdate(this.ctx, update)
      .then(({ filled }) => {
        if (filled) this.scheduleAccountRefresh()
      })
      .catch((error) => this.d.log.warn("trade update failed", { error: errorMessage(error) }))
  }

  /** Shows a new position or cash on the website soon (debounced: fills come in bursts). */
  private scheduleAccountRefresh() {
    if (this.accountRefresh || !this.d.alpaca) return
    this.accountRefresh = setTimeout(() => {
      this.accountRefresh = null
      void this.refreshAccount().catch(() => undefined)
    }, 2_000)
  }

  // ─── Start ───────────────────────────────────────────────────────────────

  async start() {
    const { bus, log, env, db, alerts, alpaca, universe } = this.d
    bus.emit("engine.started", { version: ENGINE_VERSION, instance: env.ENGINE_INSTANCE }, { summary: `Engine ${ENGINE_VERSION} started on ${env.ENGINE_INSTANCE}` })
    await this.refreshOrdered().catch(() => undefined)
    await universe.load().catch((e) => log.warn("loading the stored universe failed", { error: errorMessage(e) }))
    if (alpaca) {
      await syncOrders(db.col, alpaca).catch((e) => log.warn("initial order sync failed", { error: errorMessage(e) }))
      await this.refreshAccount().catch((e) => log.warn("initial account refresh failed", { error: errorMessage(e) }))
    }
    this.control.emitStatus("startup complete")
    if (!alpaca) await alerts.send("warning", "No Alpaca keys", "PREDICTION_ALPACA_API_KEY / _SECRET_KEY are not set: the engine runs the universe, quotes, models, news and history, but trades nothing.")
    if (!env.LLM_URL) await alerts.send("warning", "AI disabled", "LLM_URL is not set: the agent makes no decisions; the edge core and exits carry on.")

    const onError = (job: string) => (error: unknown) => log.warn(`${job} failed`, { error: errorMessage(error) })
    this.stops.push(every(10 * SEC, () => this.reporter.beat(), onError("heartbeat"), { immediate: true }))
    if (alpaca) this.stops.push(every(15 * SEC, () => this.refreshAccount(), onError("account refresh")))
    this.stops.push(every(15 * SEC, () => this.pollQuotes(), onError("quotes"), { immediate: true }))
    this.stops.push(every(30 * SEC, () => this.refreshUniverse(false).then(() => undefined), onError("universe"), { immediate: true }))
    this.stops.push(every(60 * SEC, () => this.periodicMaintenance(), onError("maintenance")))
    this.stops.push(every(60 * SEC, () => this.core.tick().then(() => undefined), onError("edge core")))
    this.stops.push(every(60 * SEC, () => this.refreshSiteData(false), onError("site data")))
    this.stops.push(every(HOUR, () => this.maybeCalibrate(), onError("calibration"), { immediate: true }))
    this.stops.push(every(24 * HOUR, () => this.checkCalendar(), onError("calendar check"), { immediate: true }))
    this.d.models?.start()
    this.d.tradeStream?.start()
    this.d.settings.onChange(() => this.d.wire.reconcile())
    // The news engine fails open: if it can't start, trading carries on exactly as before.
    void this.d.wire.start().catch((e) => log.warn("news engine failed to start", { error: errorMessage(e) }))
    await this.agent?.agent.start().catch((e) => log.warn("agent failed to start", { error: errorMessage(e) }))
  }

  /** The macro calendar file needs regenerating before any kind runs out of dates. */
  private async checkCalendar() {
    const gaps = coverageGaps(new Date())
    if (gaps.length) await this.d.alerts.send("info", "Macro calendar running out", `Regenerate packages/wire/src/macro-calendar.json: ${gaps.join("; ")}.`, { key: `calendar|${gaps.join(",")}` })
  }

  // ─── Account, quotes, universe ───────────────────────────────────────────

  /** The account and positions from Alpaca (every 15 s): the cache for the website, the books' marks, the day's loss. */
  private async refreshAccount() {
    const { alpaca, db, bus, settings, alerts } = this.d
    if (!alpaca) return
    const [account, positions] = await Promise.all([alpaca.getAccount(), alpaca.getPositions()])
    this.snapshot = { account, positions, at: new Date() }
    this.plansCache = await db.col.plans.find().toArray()
    this.heldTickers = [...new Set([...positions.map((p) => p.symbol), ...this.plansCache.map((p) => p.symbol)])]
    await writeAccountSnapshot(this.ctx, account, positions)

    const now = new Date()
    const day = marketDay(now)
    const pending = await pendingPayouts(db.col, new Set(positions.map((p) => p.symbol)), now)
    const equity = Number(account.equity) + pending
    const start = await this.dayStart(day, account, pending)
    const dayPnl = equity - start
    const dayPnlPct = start > 0 ? (dayPnl / start) * 100 : 0
    const r = settings.current.risk
    if (dayPnlPct <= -r.max_daily_loss_pct && this.lossAlertDay !== day) {
      this.lossAlertDay = day
      await alerts.send("warning", "Daily loss limit reached", `Day P&L ${dayPnlPct.toFixed(2)}% (limit −${r.max_daily_loss_pct}%): no new entries until the New York day ends. Positions are held; exits carry on.`, {
        path: `/journal/${day}`,
        key: `daily-loss|${day}`,
      })
    }
    if (Date.now() - this.lastSummaryAt >= 30 * MIN) {
      this.lastSummaryAt = Date.now()
      const starting = settings.current.account.starting_capital
      const exposure = positions.reduce((s, p) => s + (Number(p.cost_basis) || 0), 0)
      bus.emit(
        "summary.periodic",
        {
          equity_usd: roundTo(equity, 2),
          day_pnl_usd: roundTo(dayPnl, 2),
          day_pnl_pct: start > 0 ? roundTo(dayPnlPct, 2) : null,
          total_return_pct: starting > 0 ? roundTo((equity / starting - 1) * 100, 2) : null,
          positions: positions.length,
          exposure_usd: roundTo(exposure, 2),
        },
        { summary: `Equity $${equity.toFixed(2)} · ${positions.length} positions · $${exposure.toFixed(2)} at stake` },
      )
    }
  }

  /**
   * The New York day's starting equity, recorded at the day's first account refresh: the current
   * equity when this process saw the day turn, Alpaca's last_equity after a fresh start.
   */
  private dayStart(day: string, account: AlpacaAccount, pending: number) {
    const turned = this.seenDay !== null && this.seenDay !== day
    this.seenDay = day
    const fallback = turned ? Number(account.equity) + pending : (Number(account.last_equity) || Number(account.equity)) + pending
    return dayStartEquity(this.d.db.col, day, fallback)
  }

  /** The tickers with open orders of ours (for the watch set and the universe's tracked markets). */
  private async refreshOrdered() {
    this.orderedTickers = await this.d.db.col.orders.distinct("symbol", { status: { $nin: [...TERMINAL] } })
  }

  /** One poll of the watch set; moves go to the agent, the plans' exits are checked. */
  private async pollQuotes() {
    const moves = await this.d.quotes.poll()
    if (moves.length) {
      try {
        this.agent?.onMoves(moves)
      } catch (error) {
        this.d.log.warn("the agent's move observer failed", { error: errorMessage(error) })
      }
    }
    if (this.d.alpaca && this.status !== "stopping" && !this.exec.busy) {
      const notes = await checkPlanExits(this.ctx, this.exec)
      if (notes.length) this.d.log.info("plan exits", { notes })
    }
  }

  /** The universe, every `universe.refresh_minutes` (or now, when forced). */
  private async refreshUniverse(force: boolean) {
    const { universe, settings, log } = this.d
    if (!force && Date.now() - this.lastUniverseAt < settings.current.universe.refresh_minutes * MIN) return universe.stats
    this.lastUniverseAt = Date.now()
    const stats = await universe.refresh()
    log.info("universe refreshed", { markets: stats.markets, tradable: stats.tradable, modeled: stats.modeled, with_edge: stats.with_edge })
    return stats
  }

  // ─── Maintenance, the day, site data ─────────────────────────────────────

  private async periodicMaintenance() {
    const { alpaca, log } = this.d
    // A snapshot older than a minute isn't used to judge what Alpaca holds.
    const fresh = this.snapshot && Date.now() - this.snapshot.at.getTime() < MIN ? this.snapshot.positions : null
    const positions = alpaca ? (fresh ?? (await alpaca.getPositions().catch(() => null))) : null
    const notes = await maintain(this.ctx, positions, this.maintenance)
    if (notes.length) log.info("maintenance", { notes })
    await this.refreshOrdered()
    await this.rollDay(new Date())
  }

  /**
   * After New York midnight: the day just ended gets its record (the journal's day), from its
   * recorded start to the equity now. Without the broker there is no equity: nothing to record.
   */
  private async rollDay(now: Date) {
    const day = marketDay(now)
    if (this.statsDay === day) return
    const { alpaca, db, log } = this.d
    if (alpaca && this.snapshot) {
      const prev = addDays(day, -1)
      const { account, positions } = this.snapshot
      const start = await readDayStart(db.col, prev)
      if (start !== null && !(await db.col.dailyStats.findOne({ _id: prev }, { projection: { _id: 1 } }))) {
        const pending = await pendingPayouts(db.col, new Set(positions.map((p) => p.symbol)), now)
        await recordDailyStats(this.ctx, prev, { start, end: Number(account.equity) + pending }).catch((e) => log.warn("the day's record failed", { day: prev, error: errorMessage(e) }))
      }
    }
    this.statsDay = day
  }

  /** Equity history and charts for the website. */
  private async refreshSiteData(force: boolean) {
    const due = (last: number, ms: number) => force || Date.now() - last >= ms
    const keys: HistoryRangeKey[] = []
    if (this.d.alpaca) {
      if (due(this.lastHistory.intraday, 5 * MIN)) {
        keys.push("1D")
        this.lastHistory.intraday = Date.now()
      }
      if (due(this.lastHistory.long, HOUR)) {
        keys.push("1W", "1M", "1A")
        this.lastHistory.long = Date.now()
      }
      if (keys.length) await refreshHistory(this.ctx, keys)
    }
    if (due(this.lastCharts.all, 2 * HOUR)) {
      this.lastCharts = { all: Date.now(), held: Date.now() }
      this.chartList = await chartTickers(this.ctx, this.heldTickers)
      await refreshCharts(this.ctx, this.chartList)
    } else if (due(this.lastCharts.held, 10 * MIN) && this.heldTickers.length) {
      this.lastCharts.held = Date.now()
      await refreshCharts(this.ctx, this.heldTickers)
    }
  }

  /** The calibration table, rebuilt in the small hours of New York (or at once when there is none), in the background. */
  private async maybeCalibrate() {
    if (this.calibrating) return
    const { db, kalshi, log } = this.d
    const doc = await db.col.cache.findOne({ _id: CALIBRATION_KEY }, { projection: { fetched_at: 1 } })
    const age = doc ? Date.now() - doc.fetched_at.getTime() : Infinity
    const hour = Number(marketClock(new Date()).slice(0, 2))
    if (age < 20 * HOUR || (doc && (hour < 2 || hour >= 7))) return
    this.calibrating = true
    void buildCalibration(kalshi, { pauseMs: 1_000, signal: this.abort.signal, log })
      .then(async (table) => {
        if (this.abort.signal.aborted || !table.markets) return
        await writeCalibration(db.col, table)
        log.info("calibration table rebuilt", { markets: table.markets })
      })
      .catch((e) => log.warn("calibration failed", { error: errorMessage(e) }))
      .finally(() => (this.calibrating = false))
  }

  /** Sells every position at the bid (a liquidating kill switch). */
  private async liquidate(why: string): Promise<string[]> {
    const { alpaca, db } = this.d
    if (!alpaca) return []
    const positions = await alpaca.getPositions()
    const plans = await db.col.plans.find().toArray()
    const notes: string[] = []
    for (const p of positions) {
      const outcome = positionOutcome(p, (s) => plans.find((x) => x.symbol === s)?.outcome ?? null)
      if (!outcome) {
        notes.push(`${p.symbol}: side unknown, left alone`)
        continue
      }
      const dec = await this.exec.exit({ symbol: p.symbol, outcome, reason: why, decider: "rules", triggerKind: "manual" })
      notes.push(`${p.symbol} ${outcome}: ${dec.status}${dec.reason ? ` (${dec.reason})` : ""}`)
    }
    return notes
  }

  // ─── Commands ────────────────────────────────────────────────────────────

  /** The prediction bot's own commands; the shared ones (pause, kill switch, settings, replay, the agent's) go to the control plane. */
  private async handleCommand(command: Command, doc: CommandDoc): Promise<string> {
    const by = doc.created_by
    switch (command.type) {
      case "position.close": {
        if (!this.d.alpaca) throw new Error("no Alpaca keys: nothing is held")
        const dec = await this.exec.exit({ symbol: command.symbol, outcome: command.outcome, reason: `closed by the owner (${by})`, decider: "owner", triggerKind: "manual" })
        if (dec.status !== "executed") throw new Error(dec.reason ?? dec.status)
        return dec.reason ?? "sold"
      }
      case "order.cancel":
        return this.exec.cancelOrder(command.order_id)
      case "broker.sync": {
        const { alpaca, db } = this.d
        if (!alpaca) throw new Error("no Alpaca keys: nothing to sync")
        const orders = await syncOrders(db.col, alpaca)
        await this.refreshAccount()
        const notes = await maintain(this.ctx, this.snapshot?.positions ?? null, { ...this.maintenance, lastReconcile: 0 })
        // Charts and equity history are nice to have; a failure there doesn't fail the sync.
        await this.refreshSiteData(true).catch((e) => notes.push(`website data refresh failed: ${errorMessage(e)}`))
        return `synced: ${orders} orders, ${this.snapshot?.positions.length ?? 0} positions${notes.length ? `; ${notes.slice(0, 10).join("; ")}` : ""}`
      }
      case "universe.refresh": {
        const s = await this.refreshUniverse(true)
        return `${s.tradable.toLocaleString("en-US")} tradable of ${s.markets.toLocaleString("en-US")} open markets; ${s.modeled} priced by a model, ${s.with_edge} with an edge`
      }
      default:
        return this.control.handle(command, by)
    }
  }

  async shutdown(reason: string) {
    const { bus, log } = this.d
    if (this.control.status === "stopping") return
    this.control.status = "stopping"
    log.info("engine shutting down", { reason })
    bus.emit("engine.stopping", { reason }, { summary: `Engine stopping (${reason})`, level: "warn" })
    for (const stop of this.stops) stop()
    this.d.tradeStream?.stop()
    this.d.models?.stop()
    this.d.wire.stop()
    if (this.accountRefresh) clearTimeout(this.accountRefresh)
    this.agent?.agent.stop()
    // Abort in-flight AI calls and the calibration; an order already sent to the broker still completes.
    this.abort.abort()
    if (this.agent?.agent.current) await withTimeout(this.agent.agent.current, 20_000, "agent shutdown").catch(() => undefined)
    this.d.quotes.flush()
    await this.reporter.beat().catch(() => undefined)
  }
}
