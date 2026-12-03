import { randomUUID } from "node:crypto"
import { errorMessage } from "@mb/engine-kit/log"
import { convictionScale } from "@mb/prediction-core/agent"
import type { AlpacaOrder, AlpacaPosition, EventOutcome, NewEventOrder } from "@mb/prediction-core/alpaca"
import type { CycleKind, DecisionAction, DecisionDoc, PositionPlanDoc } from "@mb/prediction-core/db"
import { planId } from "@mb/prediction-core/db"
import type { Decider, RiskCheck } from "@mb/prediction-core/events"
import { sizeAtOrBetter } from "@mb/prediction-core/kalshi"
import { buyPrice, FEE_PER_CONTRACT, limitCents, type MarketDoc, MODEL_LABEL, type ModelName, outcomeProb, round2, round4, spreadOf, yesMid } from "@mb/prediction-core/markets"
import { sizeContracts } from "@mb/prediction-core/models"
import { formatDateTime, marketDay, marketTime } from "@mb/prediction-core/time"
import { AlpacaError, alpacaBuyPrice, alpacaSellPrice, quoteFromAlpaca } from "../alpaca/client"
import { isOpenStatus as isMarketOpen } from "../market/markets"
import { type EngineContext, nowOf } from "./context"
import { cents, edgeCents, money, pct, side } from "./format"
import { recordForecast } from "./ledger"
import { clientId, isOpenStatus, isOurs, openOrders, rememberSide, saveOrders, saveRejectedOrder, waitForFill } from "./orders"
import { computeRiskState, dayStartEquity, exposureOf, pendingPayouts, positionOutcome, type RiskState } from "./risk"
import { announceFill } from "./trade-updates"

/**
 * One execution path for the edge core, the agent and the owner (docs/plans/PREDICTION.md §4.4–4.6).
 * Every request becomes a `decisions` document with every rule evaluated on it, pass or fail, in
 * order; the first failure is the rejection's reason. Entries are checked in this order:
 *
 *   engine running · kill switch · breaker pause · broker configured · market open and tradable ·
 *   close window (and in-play sports) · price range · spread · listed on Alpaca and Alpaca's quote
 *   within `risk.quote_tolerance` of Kalshi's · edge after the fee · no position or open order on
 *   either side of the market · re-entry cooldown · daily loss · orders per day · open positions ·
 *   position, event and category caps · cash less the reserve · Kalshi's book depth × max_book_take_pct
 *   · size (fractional Kelly, × the agent's conviction scale) and the minimum order
 *
 * and sent as a limit at Alpaca's touch: `ioc` (fills now at that price or not at all), or `gtd`
 * resting at the agent's price until its expiry. The path waits for the fill, then saves the order,
 * the position's plan, the forecast (./ledger.ts), events and the Discord message. Exits sell the
 * whole position at Alpaca's bid, `ioc`, and are allowed whatever the run state (they lower risk).
 *
 * Requests run one at a time, so two deciders can never both pass a cap that only one fits under.
 */

export type EntryRequest = {
  symbol: string
  outcome: EventOutcome
  /** The decider's probability that THIS outcome happens (for no: that the market resolves No). */
  probability: number
  /** The most it pays per contract (null: Alpaca's current ask). */
  maxPrice?: number | null
  decider: "core" | "agent"
  /** The model behind a core entry; the agent's is "agent". */
  model?: ModelName | null
  /** 1–10, the agent's: scales its Kelly stake from 0.75× to 1.25×. */
  conviction?: number | null
  thesis: string
  evidence?: string[]
  episodeId?: string
  wireItemIds?: string[]
  /** ioc (default): now at the touch or not at all. gtd: rests at the limit until `expiresAt` (the agent's). */
  tif?: "ioc" | "gtd"
  expiresAt?: Date | null
  /** The plan's exits: sell when the outcome's bid reaches take_profit or falls to stop. */
  takeProfit?: number | null
  stop?: number | null
  triggerKind?: CycleKind
}

export type ExitRequest = {
  symbol: string
  outcome: EventOutcome
  /** Why it sells, in a few words ("take-profit at 71¢", "closed by the owner"). */
  reason: string
  decider: Decider
  /** The decider's probability of the outcome now, when it states one. */
  probability?: number | null
  episodeId?: string
  wireItemIds?: string[]
  triggerKind?: CycleKind
}

export type AdjustRequest = { symbol: string; outcome: EventOutcome; takeProfit: number | null; stop: number | null; decider: Decider; probability?: number | null; rationale: string; episodeId?: string }

export type HoldRequest = { symbol: string; outcome: EventOutcome; probability?: number | null; decider: Decider; rationale: string; evidence?: string[]; episodeId?: string; wireItemIds?: string[] }

export type ExecutionHooks = {
  /** Why new entries are paused (the agent's drawdown breaker…), or null. */
  entriesPaused?: () => string | null
  /** Whether a sports market's game has started (null: unknown). */
  inPlay?: (m: MarketDoc) => boolean | null
  /** After any fill (the engine refreshes the account snapshot). */
  onFill?: () => void
  /** How long an immediate order rests before what's left is cancelled (IMMEDIATE_WAIT_MS; tests pass 0). */
  immediateWaitMs?: number
}

/**
 * Alpaca's paper simulator rejects `ioc` and `fok` on event contracts (probed 2026-12-03: an `ioc`
 * buy at the ask was rejected in 9 ms with no reason, while `day` and `gtc` are accepted), though its
 * docs list them. So an immediate order is sent as a `day` limit at the touch, given this long to
 * fill, and what's left is cancelled: `ioc`'s behavior.
 */
export const IMMEDIATE_WAIT_MS = 8_000

/** Alpaca lists a market and it's active: answers kept this long per event. */
const LISTING_TTL_MS = 10 * 60_000
/** Alpaca's clock is read at most this often. */
const CLOCK_MS = 60_000
/** A resting (gtd) order's default life. */
const DEFAULT_GTD_MS = 4 * 3_600_000
const MIN = 60_000

/** What a decision records about its request. */
type DecisionMeta = {
  symbol: string
  outcome: EventOutcome | null
  decider: Decider
  thesis: string
  probability?: number | null
  model?: ModelName | null
  conviction?: number | null
  evidence?: string[]
  episodeId?: string
  wireItemIds?: string[]
  triggerKind?: CycleKind
}

type Outcome = Pick<DecisionDoc, "status" | "reason"> & Partial<Pick<DecisionDoc, "price" | "qty" | "notional" | "order_ids" | "checks" | "market_price" | "edge">>

/** Rules evaluated in order; after the first failure the rest are skipped. */
class CheckList {
  readonly checks: RiskCheck[] = []
  failed = false

  check(name: string, ok: boolean, okDetail: string, failDetail: string) {
    if (this.failed) return false
    this.checks.push({ name, ok, detail: ok ? okDetail : failDetail })
    if (!ok) this.failed = true
    return ok
  }

  get reason() {
    return this.checks.find((c) => !c.ok)?.detail ?? null
  }
}

const reject = (c: CheckList, extra: Partial<Outcome> = {}): Outcome => ({ status: "rejected", reason: c.reason, checks: c.checks, ...extra })

const triggerOf = (decider: Decider): CycleKind => (decider === "core" ? "core" : decider === "agent" ? "agent" : decider === "owner" ? "manual" : "price_move")

export class Execution {
  private chain: Promise<unknown> = Promise.resolve()
  private pending = 0
  private readonly listings = new Map<string, { at: number; active: Set<string> }>()

  constructor(
    private readonly ctx: EngineContext,
    private readonly hooks: ExecutionHooks = {},
  ) {}

  private clock: { at: number; open: boolean; next_open: string | null } | null = null

  /**
   * Why no order can go to Alpaca now (risk.alpaca_hours_only: the stock market is closed, and its
   * paper simulator leaves event-contract orders pending), or null. Alpaca's clock is read at most
   * once a minute; a failed read never blocks.
   */
  async alpacaClosed(now = nowOf(this.ctx)): Promise<string | null> {
    const { alpaca, settings } = this.ctx
    if (!alpaca || !settings.current.risk.alpaca_hours_only) return null
    if (!this.clock || now.getTime() - this.clock.at >= CLOCK_MS) {
      try {
        const c = await alpaca.getClock()
        this.clock = { at: now.getTime(), open: c.is_open, next_open: c.next_open ?? null }
      } catch {
        return null
      }
    }
    if (this.clock.open) return null
    const next = this.clock.next_open ? ` (it opens ${formatDateTime(new Date(this.clock.next_open))})` : ""
    return `Alpaca's paper simulator works event-contract orders only while the US stock market is open${next}`
  }

  /** A request is running or waiting. */
  get busy() {
    return this.pending > 0
  }

  private serially<T>(label: string, work: () => Promise<T>): Promise<T> {
    this.pending += 1
    const run = this.chain.then(async () => {
      this.ctx.setCycleState("executing", label)
      try {
        return await work()
      } finally {
        this.ctx.setCycleState("idle")
      }
    })
    this.chain = run.catch(() => undefined)
    return run.finally(() => (this.pending -= 1))
  }

  /** Opens a position: every entry rule, then a limit at the touch. Never throws: a failure is a `failed` decision. */
  enter(req: EntryRequest): Promise<DecisionDoc> {
    return this.serially(`buy ${req.outcome} ${req.symbol}`, () => this.guarded("buy", req, (id) => this.doEnter(req, id)))
  }

  /**
   * Sells a held position at Alpaca's bid, `ioc`, for the owner only (the close button, the
   * liquidating kill switch); allowed whatever the run state. The bot itself never sells: every
   * position is held until its market settles (the owner's rule since 2026-12-03), so a sale any
   * other decider asks for is refused and recorded.
   */
  exit(req: ExitRequest): Promise<DecisionDoc> {
    return this.serially(`sell ${req.outcome} ${req.symbol}`, () => this.guarded("sell", { ...req, thesis: req.reason }, (id) => this.doExit(req, id)))
  }

  /** Sets a held position's take-profit and stop (the plan's; maintenance sells on them). */
  adjustExits(req: AdjustRequest): Promise<DecisionDoc> {
    return this.serially(`adjust ${req.symbol}`, () => this.guarded("adjust_exits", { ...req, thesis: req.rationale }, () => this.doAdjust(req)))
  }

  /** Records a decision to keep a position (the agent's review), refreshing the plan's probability and review mark. */
  hold(req: HoldRequest): Promise<DecisionDoc> {
    return this.serially(`hold ${req.symbol}`, () => this.guarded("hold", { ...req, thesis: req.rationale }, () => this.doHold(req)))
  }

  private async guarded(action: DecisionAction, req: DecisionMeta, run: (id: string) => Promise<Outcome>) {
    const id = randomUUID()
    const m = await this.market(req.symbol)
    this.ctx.bus.emit(
      "ai.decision.proposed",
      { decision_id: id, symbol: req.symbol, outcome: req.outcome, action, decider: req.decider, probability: req.probability ?? null, conviction: req.conviction ?? null, rationale: req.thesis.slice(0, 400) },
      { summary: `${req.symbol}: ${action.replace(/_/g, " ")}${req.outcome ? ` ${req.outcome}` : ""} (${req.decider})`, instrument: req.symbol },
    )
    let outcome: Outcome
    try {
      outcome = await run(id)
    } catch (error) {
      outcome = { status: "failed", reason: errorMessage(error).slice(0, 400) }
    }
    return this.record(id, action, req, m, outcome)
  }

  private async market(symbol: string): Promise<MarketDoc | null> {
    const m = this.ctx.markets.get(symbol)
    if (m) return m
    return this.ctx.col.markets.findOne({ _id: symbol })
  }

  private async record(id: string, action: DecisionAction, req: DecisionMeta, m: MarketDoc | null, o: Outcome): Promise<DecisionDoc> {
    const { col, bus } = this.ctx
    const now = nowOf(this.ctx)
    const checks = o.checks ?? []
    const doc: DecisionDoc = {
      _id: id,
      trading_day: marketDay(now),
      created_at: now,
      symbol: req.symbol,
      event_ticker: m?.event_ticker ?? req.symbol,
      category: m?.category ?? "other",
      title: m?.title ?? req.symbol,
      outcome: req.outcome,
      action,
      decider: req.decider,
      trigger_kind: req.triggerKind ?? triggerOf(req.decider),
      model: req.model ?? (req.decider === "agent" ? "agent" : null),
      probability: req.probability ?? null,
      market_price: o.market_price ?? (m && req.outcome ? (buyPrice(m, req.outcome) ?? null) : null),
      edge: o.edge ?? null,
      conviction: req.conviction ?? null,
      rationale: req.thesis.slice(0, 2_000),
      evidence: (req.evidence ?? []).slice(0, 8),
      ...(req.wireItemIds?.length ? { wire_item_ids: req.wireItemIds } : {}),
      ...(req.episodeId ? { agent_episode_id: req.episodeId } : {}),
      status: o.status,
      reason: o.reason,
      checks,
      price: o.price ?? null,
      qty: o.qty ?? null,
      notional: o.notional ?? null,
      order_ids: o.order_ids ?? [],
    }
    await col.decisions.insertOne(doc)
    if (checks.length) {
      const approved = checks.every((c) => c.ok)
      bus.emit(
        "risk.checked",
        { decision_id: id, symbol: req.symbol, action, approved, reasons: checks.filter((c) => !c.ok).map((c) => c.detail), checks: checks.slice(0, 25), qty: doc.qty, notional_usd: doc.notional },
        { summary: approved ? `Risk approved ${req.symbol} (${checks.length} checks)` : `Risk rejected ${req.symbol}: ${o.reason}`, level: approved ? "info" : "debug", instrument: req.symbol },
      )
    }
    bus.emit(
      "decision.result",
      { decision_id: id, symbol: req.symbol, action, status: o.status, reason: o.reason },
      { summary: `${req.symbol} ${action.replace(/_/g, " ")}: ${o.status}${o.reason ? ` (${o.reason})` : ""}`, level: o.status === "failed" ? "warn" : o.status === "rejected" ? "debug" : "info", instrument: req.symbol },
    )
    return doc
  }

  /** Whether Alpaca lists the market as active (its contracts endpoint, per event, cached). */
  private async listed(m: MarketDoc): Promise<boolean> {
    const alpaca = this.ctx.alpaca!
    const now = nowOf(this.ctx).getTime()
    const hit = this.listings.get(m.event_ticker)
    if (hit && now - hit.at < LISTING_TTL_MS) return hit.active.has(m._id)
    const contracts = await alpaca.listContracts([m.event_ticker])
    const active = new Set(contracts.filter((c) => c.status === "active" && (!c.exchange_status || c.exchange_status === "active")).map((c) => c.symbol))
    this.listings.set(m.event_ticker, { at: now, active })
    if (this.listings.size > 500) for (const [k, v] of this.listings) if (now - v.at > LISTING_TTL_MS) this.listings.delete(k)
    return active.has(m._id)
  }

  /** The account, positions and the risk state, fresh from Alpaca. */
  async riskState(now = nowOf(this.ctx)): Promise<{ risk: RiskState; positions: AlpacaPosition[]; account: Awaited<ReturnType<NonNullable<EngineContext["alpaca"]>["getAccount"]>> }> {
    const { alpaca, col, settings } = this.ctx
    const day = marketDay(now)
    const [account, positions, ordersToday] = await Promise.all([alpaca!.getAccount(), alpaca!.getPositions(), col.orders.countDocuments({ created_at: { $gte: marketTime(day, "00:00") } })])
    const pending = await pendingPayouts(col, new Set(positions.map((p) => p.symbol)), now)
    const start = await dayStartEquity(col, day, (Number(account.last_equity) || Number(account.equity)) + pending, now, { record: false })
    const risk = computeRiskState({ account, openPositions: positions.length, ordersToday, pendingPayoutUsd: pending, dayStartEquity: start, settings: settings.current })
    return { risk, positions, account }
  }

  private async doEnter(req: EntryRequest, decisionId: string): Promise<Outcome> {
    const { ctx } = this
    const { col, settings, bus, log } = ctx
    const s = settings.current
    const r = s.risk
    const now = nowOf(ctx)
    const st = ctx.state.state
    const c = new CheckList()
    const m = await this.market(req.symbol)
    const o = req.outcome
    const tif = req.tif ?? "ioc"

    c.check("engine", st.status === "running", "trading is running", `trading is ${st.status}`)
    c.check("kill switch", !st.kill_switch.engaged, "off", `the kill switch is engaged${st.kill_switch.reason ? `: ${st.kill_switch.reason}` : ""}`)
    const paused = this.hooks.entriesPaused?.() ?? null
    c.check("breaker", !paused, "no pause on new entries", paused ?? "")
    c.check("broker", ctx.alpaca !== null, "Alpaca paper account", "no Alpaca keys: the bot trades nothing")
    const closed = c.failed ? null : await this.alpacaClosed(now)
    c.check("Alpaca's hours", !closed, "the stock market is open", closed ?? "")
    c.check(
      "market",
      !!m && isMarketOpen(m.status) && !m.result && m.tradable,
      `${m?.title ?? req.symbol}: open and tradable`,
      !m ? "not a market in the universe" : m.result ? "already settled" : !isMarketOpen(m.status) ? `not open (${m.status})` : `not tradable: ${m.reason ?? "fails the universe's filters"}`,
    )
    if (c.failed || !m) return reject(c)

    const minutes = (m.close_time.getTime() - now.getTime()) / MIN
    c.check(
      "close window",
      minutes >= r.min_minutes_to_close && minutes <= r.max_days_to_close * 1_440,
      `closes in ${minutes < 1_440 ? `${Math.round(minutes)} min` : `${Math.round(minutes / 1_440)} days`}`,
      minutes < r.min_minutes_to_close ? `closes in ${Math.max(0, Math.round(minutes))} min (entries need ${r.min_minutes_to_close})` : `closes in ${Math.round(minutes / 1_440)} days (entries up to ${r.max_days_to_close})`,
    )
    if (m.category === "sports" && !s.models.sports.in_play_entries) {
      const inPlay = this.hooks.inPlay?.(m) ?? null
      c.check("in play", inPlay !== true, inPlay === false ? "the game hasn't started" : "pre-game (unknown start)", "the game has started: no new entries in play (models.sports.in_play_entries)")
    }
    const q = await ctx.quotes.fresh(req.symbol, 30_000)
    const kPrice = q ? buyPrice(q, o) : null
    c.check(
      "price range",
      kPrice !== null && kPrice >= r.min_price - 1e-9 && kPrice <= r.max_price + 1e-9,
      `${side(o)} at ${cents(kPrice)} on Kalshi`,
      kPrice === null ? `no ${side(o)} seller on Kalshi` : `${side(o)} at ${cents(kPrice)}, outside ${cents(r.min_price)}–${cents(r.max_price)}`,
    )
    const spread = q ? spreadOf(q) : null
    c.check("spread", spread !== null && spread <= r.max_spread + 1e-9, `${cents(spread)} wide`, spread === null ? "one-sided book" : `spread ${cents(spread)} wider than ${cents(r.max_spread)}`)
    if (c.failed || kPrice === null) return reject(c, { market_price: kPrice })

    const alpaca = ctx.alpaca!
    const listed = await this.listed(m)
    c.check("listed on Alpaca", listed, "active on Alpaca", "Alpaca doesn't list this market as active")
    if (c.failed) return reject(c, { market_price: kPrice })
    const aq = quoteFromAlpaca((await alpaca.latestQuotes([req.symbol]))[req.symbol], now)
    const aPrice = alpacaBuyPrice(aq, o)
    c.check(
      "Alpaca quote",
      aPrice !== null && Math.abs(aPrice - kPrice) <= r.quote_tolerance + 1e-9,
      `Alpaca ${cents(aPrice)} vs Kalshi ${cents(kPrice)}`,
      aPrice === null ? `Alpaca shows no ${side(o)} seller` : `Alpaca's ${cents(aPrice)} differs from Kalshi's ${cents(kPrice)} by more than ${cents(r.quote_tolerance)}`,
    )
    if (c.failed || aPrice === null) return reject(c, { market_price: kPrice })

    let limit = limitCents(aPrice, "up")
    const cap = req.maxPrice ?? null
    if (cap !== null && cap < limit - 1e-9) {
      if (tif === "ioc") c.check("max price", false, "", `the ask ${cents(limit)} is above the most it pays, ${cents(cap)}`)
      else limit = limitCents(cap, "down")
    }
    // A probability by which the other side is the cheap one: the sides were swapped (an agent
    // decision of 2026-12-03 argued for Yes at 97.8% and answered No at 97.8%).
    const other = o === "yes" ? "no" : "yes"
    const otherPrice = q ? buyPrice(q, other) : null
    const otherEdge = otherPrice === null ? null : round4(1 - req.probability - otherPrice - FEE_PER_CONTRACT)
    c.check(
      "side",
      otherEdge === null || otherEdge <= 0,
      `${pct(req.probability)} for ${side(o)}: ${side(other)} isn't cheap`,
      `${pct(req.probability)} for ${side(o)} leaves ${pct(round4(1 - req.probability))} for ${side(other)}, which sells at ${cents(otherPrice)}: by this probability ${side(other)} is the cheap side, so the sides look swapped`,
    )
    if (c.failed) return reject(c, { market_price: aPrice })

    const edge = round4(req.probability - limit - FEE_PER_CONTRACT)
    const minEdge = req.decider === "agent" ? s.edge.agent_min : s.edge.core_min
    c.check("edge", edge >= minEdge - 1e-9, `${edgeCents(edge)} after the fee at ${cents(limit)} (${pct(req.probability)}; minimum ${edgeCents(minEdge)})`, `edge ${edgeCents(edge)} after the fee at ${cents(limit)} is below ${edgeCents(minEdge)} (${pct(req.probability)})`)
    if (c.failed) return reject(c, { market_price: aPrice, edge })

    const day = marketDay(now)
    const [{ risk, positions }, openHere, recentExit, dbOpen, corePlans] = await Promise.all([
      this.riskState(now),
      alpaca.listOrders({ status: "open", symbols: req.symbol, limit: 50 }),
      col.orders.findOne({ symbol: req.symbol, side: "sell", filled_qty: { $gt: 0 }, filled_at: { $gte: new Date(now.getTime() - r.reentry_cooldown_minutes * MIN) } }, { projection: { filled_at: 1 } }),
      openOrders(col),
      col.plans.countDocuments({ book: "core" }),
    ])
    const recentSettle = r.reentry_cooldown_minutes > 0 ? await col.settlements.findOne({ symbol: req.symbol, settled_at: { $gte: new Date(now.getTime() - r.reentry_cooldown_minutes * MIN) } }) : null
    const held = positions.find((p) => p.symbol === req.symbol)
    c.check(
      "no position",
      !held && openHere.length === 0,
      "nothing held or ordered on this market",
      held ? `already holds ${held.event_outcome ?? "a side"} on this market: the bot never adds or holds both sides` : `an open order on this market (${openHere[0]?.side} ${openHere[0]?.event_outcome ?? ""})`,
    )
    c.check("cooldown", !recentExit && !recentSettle, "not sold here recently", `left this market less than ${r.reentry_cooldown_minutes} min ago`)
    c.check("daily loss", !risk.daily_loss_hit, `day P&L ${risk.day_pnl_pct}%`, `the day's loss limit is hit (${risk.day_pnl_pct}% ≤ −${r.max_daily_loss_pct}%)`)
    c.check("orders today", risk.orders_left > 0, `${risk.orders_today}/${r.max_orders_per_day}`, `the daily order limit (${r.max_orders_per_day}) is reached`)
    c.check("open positions", risk.open_positions < r.max_open_positions, `${risk.open_positions}/${r.max_open_positions}`, `max open positions (${r.max_open_positions}) reached`)
    if (req.decider === "core") c.check("core positions", corePlans < s.core.max_positions, `${corePlans}/${s.core.max_positions}`, `the core holds its maximum ${s.core.max_positions} positions`)
    if (c.failed) return reject(c, { market_price: aPrice, edge })

    const marketOf = (symbol: string) => (symbol === m._id ? m : ctx.markets.get(symbol))
    const exposure = exposureOf(
      [
        ...positions.map((p) => ({ symbol: p.symbol, cost: Number(p.cost_basis) || Number(p.qty) * Number(p.avg_entry_price) })),
        ...dbOpen.filter((x) => x.side === "buy").map((x) => ({ symbol: x.symbol, cost: Math.max(0, x.qty - x.filled_qty) * ((x.limit_price ?? 0) + FEE_PER_CONTRACT) })),
      ],
      marketOf,
    )
    const equity = risk.equity
    const positionCap = (equity * r.max_position_pct) / 100
    const eventRoom = (equity * r.max_event_pct) / 100 - (exposure.byEvent.get(m.event_ticker) ?? 0)
    const categoryRoom = (equity * r.max_category_pct) / 100 - (exposure.byCategory.get(m.category) ?? 0)
    c.check(
      "caps",
      eventRoom > 0 && categoryRoom > 0,
      `room ${money(positionCap)} in the market, ${money(eventRoom)} in the event, ${money(categoryRoom)} in ${m.category}`,
      eventRoom <= 0 ? `the event's cap (${r.max_event_pct}% of equity) is used up` : `the ${m.category} cap (${r.max_category_pct}% of equity) is used up`,
    )
    c.check("cash", risk.deployable_cash > 0, `${money(risk.deployable_cash)} deployable (${money(risk.cash)} cash, ${money(risk.reserve_usd)} reserve)`, `no cash beyond the ${r.cash_reserve_pct}% reserve`)
    if (c.failed) return reject(c, { market_price: aPrice, edge })

    const book = await ctx.quotes.book(req.symbol)
    const shown = sizeAtOrBetter(book, o, Math.max(limit, kPrice))
    const depthCap = Math.floor((shown * r.max_book_take_pct) / 100)
    c.check("book depth", depthCap >= 1, `${Math.round(shown).toLocaleString("en-US")} shown at or better than ${cents(Math.max(limit, kPrice))}; takes at most ${depthCap.toLocaleString("en-US")}`, `Kalshi's book shows ${Math.round(shown)} at or better than ${cents(Math.max(limit, kPrice))}`)
    if (c.failed) return reject(c, { market_price: aPrice, edge })

    const scale = req.decider === "agent" ? convictionScale(req.conviction ?? 5) : 1
    const sized = sizeContracts({ p: req.probability, price: limit, equity, kelly: r.kelly_fraction, scale, capsUsd: [positionCap, eventRoom, categoryRoom, risk.deployable_cash, depthCap * (limit + FEE_PER_CONTRACT)] })
    const qty = sized.qty
    const notional = round2(qty * limit)
    c.check(
      "size",
      qty >= 1 && notional >= r.min_order_usd,
      `${qty} contracts at ${cents(limit)} (${money(notional)}; Kelly ${sized.kellyPct.toFixed(1)}% of equity at ${r.kelly_fraction}×${scale !== 1 ? `, ×${scale.toFixed(2)} for conviction` : ""})`,
      qty < 1 ? `sizes to 0 contracts (Kelly ${sized.kellyPct.toFixed(1)}% of equity)` : `${money(notional)} is below the ${money(r.min_order_usd)} minimum order`,
    )
    if (c.failed) return reject(c, { market_price: aPrice, edge })

    // ─── The order ──────────────────────────────────────────────────────────
    const order: NewEventOrder & { client_order_id: string } = {
      symbol: req.symbol,
      qty: String(qty),
      side: "buy",
      type: "limit",
      limit_price: limit.toFixed(2),
      time_in_force: tif,
      event_outcome: o,
      client_order_id: clientId(req.decider),
      ...(tif === "gtd" ? { expires_at: new Date((req.expiresAt ?? new Date(now.getTime() + DEFAULT_GTD_MS)).getTime()).toISOString() } : {}),
    }
    const placed = await this.submit(order, req.decider, decisionId, "entry")
    if ("refused" in placed) return { status: "failed", reason: placed.refused, checks: c.checks, market_price: aPrice, edge }
    const got = Math.floor(Number(placed.filled_qty))
    if (got >= 1) {
      const price = Number(placed.filled_avg_price ?? limit)
      await this.opened(req, m, placed, got, price, yesMid(q ?? m), decisionId)
      return {
        status: "executed",
        reason: `bought ${got}${got < qty ? ` of ${qty}` : ""} ${side(o)} at ${cents(price)}`,
        checks: c.checks,
        market_price: aPrice,
        edge,
        price,
        qty: got,
        notional: round2(got * price),
        order_ids: [placed.id],
      }
    }
    if (isOpenStatus(placed.status) && tif === "gtd") {
      // The plan and the forecast now (the plan keeps the exits; maintenance announces the fill).
      await this.opened(req, m, placed, 0, limit, yesMid(q ?? m), decisionId)
      return { status: "executed", reason: `resting: buy ${qty} ${side(o)} at ${cents(limit)} until ${order.expires_at}`, checks: c.checks, market_price: aPrice, edge, price: limit, qty, notional, order_ids: [placed.id] }
    }
    if (isOpenStatus(placed.status)) await alpaca.cancelOrder(placed.id).catch(() => undefined)
    log.info("entry not filled", { symbol: req.symbol, outcome: o, limit, status: placed.status })
    bus.emit("order.canceled", { order_id: placed.id, symbol: req.symbol, reason: `nothing filled at ${cents(limit)}` }, { summary: `Not filled: buy ${side(o)} ${req.symbol} at ${cents(limit)}`, instrument: req.symbol, level: "debug" })
    return { status: "failed", reason: `nothing filled at ${cents(limit)} (${placed.status})`, checks: c.checks, market_price: aPrice, edge, order_ids: [placed.id] }
  }

  /**
   * Sends an order and waits for it. Alpaca's refusal is saved with its message verbatim (the
   * order's `reject_reason`), logged and streamed, and comes back as `{ refused }`.
   */
  private async submit(order: NewEventOrder & { client_order_id: string }, decider: Decider, decisionId: string, role: "entry" | "exit"): Promise<AlpacaOrder | { refused: string }> {
    const { ctx } = this
    const alpaca = ctx.alpaca!
    let placed: AlpacaOrder
    const immediate = order.time_in_force === "ioc"
    rememberSide(order.client_order_id, order.event_outcome)
    try {
      placed = await alpaca.submitOrder(immediate ? { ...order, time_in_force: "day" } : order)
    } catch (error) {
      if (!(error instanceof AlpacaError)) throw error
      await saveRejectedOrder(ctx.col, order, error.reason, { decisionId, decider, role }, nowOf(ctx))
      ctx.log.warn("Alpaca refused an order", { symbol: order.symbol, outcome: order.event_outcome, side: order.side, qty: order.qty, limit: order.limit_price, status: error.status, reason: error.reason })
      ctx.bus.emit("order.rejected", { order_id: order.client_order_id, symbol: order.symbol, reason: error.reason }, { summary: `Alpaca refused ${order.side} ${side(order.event_outcome)} ${order.symbol}: ${error.reason}`, instrument: order.symbol, level: "warn" })
      return { refused: `Alpaca refused the order: ${error.reason}` }
    }
    ctx.bus.emit(
      "order.submitted",
      { order_id: placed.id, symbol: order.symbol, outcome: order.event_outcome, side: order.side, qty: Number(order.qty), limit_price: Number(order.limit_price), time_in_force: order.time_in_force, purpose: role },
      { summary: `Order sent: ${order.side} ${order.qty} ${side(order.event_outcome)} ${order.symbol} at ${cents(Number(order.limit_price))} (${order.time_in_force})`, instrument: order.symbol },
    )
    let done = order.time_in_force === "gtd" ? await waitForFill(alpaca, placed, 1_500) : await waitForFill(alpaca, placed, immediate ? (this.hooks.immediateWaitMs ?? IMMEDIATE_WAIT_MS) : undefined)
    if (immediate && isOpenStatus(done.status)) {
      // What didn't fill in time is cancelled; then the order's final state (a fill can race the cancel).
      await alpaca.cancelOrder(done.id).catch(() => undefined)
      done = await waitForFill(alpaca, await alpaca.getOrder(done.id).catch(() => done), 5_000)
    }
    await saveOrders(ctx.col, [done], { decisionId, decider, outcome: order.event_outcome, role })
    if (done.status === "rejected") {
      ctx.log.warn("Alpaca rejected an order", { symbol: order.symbol, outcome: order.event_outcome, side: order.side, order_id: done.id })
      ctx.bus.emit("order.rejected", { order_id: done.id, symbol: order.symbol, reason: "rejected by Alpaca" }, { summary: `Order rejected: ${order.side} ${side(order.event_outcome)} ${order.symbol}`, instrument: order.symbol, level: "warn" })
    }
    return done
  }

  /** After an entry fills (or rests: `got` 0): the plan, the forecast, and for a fill its events and Discord. */
  private async opened(req: EntryRequest, m: MarketDoc, order: AlpacaOrder, got: number, price: number, marketPYes: number | null, decisionId: string) {
    const { ctx } = this
    const now = nowOf(ctx)
    const o = req.outcome
    const tp = req.takeProfit !== null && req.takeProfit !== undefined && req.takeProfit > price ? req.takeProfit : null
    const stop = req.stop !== null && req.stop !== undefined && req.stop < price ? req.stop : null
    const plan: PositionPlanDoc = {
      _id: planId(req.symbol, o),
      symbol: req.symbol,
      outcome: o,
      event_ticker: m.event_ticker,
      category: m.category,
      title: m.title,
      book: req.decider === "agent" ? "agent" : "core",
      model: req.model ?? (req.decider === "agent" ? "agent" : null),
      decision_id: decisionId,
      entry_probability: req.probability,
      probability: req.probability,
      entry_price: price,
      take_profit: tp,
      stop,
      thesis: req.thesis.slice(0, 2_000),
      close_time: m.close_time,
      opened_at: now,
      updated_at: now,
      last_review_at: req.decider === "agent" ? now : null,
      last_review_price: price,
    }
    await ctx.col.plans.replaceOne({ _id: plan._id }, plan, { upsert: true })
    await recordForecast(
      ctx.col,
      {
        symbol: req.symbol,
        event_ticker: m.event_ticker,
        category: m.category,
        source: req.model ?? "agent",
        decision_id: decisionId,
        p_yes: o === "yes" ? req.probability : 1 - req.probability,
        market_p_yes: marketPYes,
        close_time: m.close_time,
      },
      now,
    ).catch((e) => ctx.log.warn("recording a forecast failed", { symbol: req.symbol, error: errorMessage(e) }))
    if (got < 1) return
    announceFill(ctx.bus, { id: order.id, symbol: req.symbol, outcome: o, side: "buy", filled_qty: got, price, qty: Number(order.qty ?? got) })
    ctx.bus.emit("position.opened", { symbol: req.symbol, outcome: o, qty: got, price, decider: req.decider }, { summary: `Opened ${got} ${side(o)} on ${m.title} at ${cents(price)}`, instrument: req.symbol })
    const who = req.decider === "agent" ? `the agent ${pct(req.probability)}` : `${MODEL_LABEL[req.model ?? "agent"].toLowerCase()} ${pct(req.probability)}`
    await ctx.alerts
      .success(`Bought ${got} ${side(o)} on "${m.title}" at ${cents(price)}, ${who}`, `[paper] ${money(got * price)} (fees ${money(got * FEE_PER_CONTRACT)}). ${req.thesis.slice(0, 300)}`, {
        path: `/markets/${req.symbol}`,
        key: `buy|${order.id}`,
        fields: { Event: m.event_title ?? m.event_ticker, Closes: m.close_time.toISOString().slice(0, 16).replace("T", " ") + " UTC", "Take profit": tp !== null ? cents(tp) : null, Stop: stop !== null ? cents(stop) : null },
      })
      .catch(() => undefined)
    this.hooks.onFill?.()
  }

  private async doExit(req: ExitRequest, decisionId: string): Promise<Outcome> {
    const { ctx } = this
    const c = new CheckList()
    c.check("held to settlement", req.decider === "owner", "the owner's sale", "positions are held until their market settles: only the owner sells")
    if (c.failed) return reject(c)
    c.check("broker", ctx.alpaca !== null, "Alpaca paper account", "no Alpaca keys: nothing is held")
    if (c.failed) return reject(c)
    const alpaca = ctx.alpaca!
    const now = nowOf(ctx)
    const closed = await this.alpacaClosed(now)
    c.check("Alpaca's hours", !closed, "the stock market is open", `${closed ?? ""}: the sale waits`)
    if (c.failed) return reject(c)
    const plans = await ctx.col.plans.find({ symbol: req.symbol }).toArray()
    const positions = await alpaca.getPositions()
    const position = positions.find((p) => p.symbol === req.symbol && positionOutcome(p, () => (plans.length === 1 ? plans[0]!.outcome : null)) === req.outcome)
    const heldQty = position ? Math.floor(Number(position.qty)) : 0
    c.check("held", heldQty >= 1, `${heldQty} ${side(req.outcome)} held`, `no ${side(req.outcome)} position on this market`)
    if (c.failed || !position) return reject(c)

    // Our open orders on the market first (a resting buy, an earlier sell).
    const open = await alpaca.listOrders({ status: "open", symbols: req.symbol, limit: 50 })
    await Promise.all(open.filter((x) => isOurs(x.client_order_id)).map((x) => alpaca.cancelOrder(x.id).catch(() => undefined)))
    const aq = quoteFromAlpaca((await alpaca.latestQuotes([req.symbol]))[req.symbol], now)
    const bid = alpacaSellPrice(aq, req.outcome)
    c.check("buyer", bid !== null, `${side(req.outcome)} bid ${cents(bid)} on Alpaca`, `no ${side(req.outcome)} buyer on Alpaca`)
    if (c.failed || bid === null) return reject(c)
    const limit = limitCents(bid, "down")
    const order: NewEventOrder & { client_order_id: string } = {
      symbol: req.symbol,
      qty: String(heldQty),
      side: "sell",
      type: "limit",
      limit_price: limit.toFixed(2),
      time_in_force: "ioc",
      event_outcome: req.outcome,
      client_order_id: clientId(req.decider === "owner" ? "owner" : req.decider),
    }
    const placed = await this.submit(order, req.decider, decisionId, "exit")
    if ("refused" in placed) return { status: "failed", reason: placed.refused, checks: c.checks, market_price: bid }
    const got = Math.floor(Number(placed.filled_qty))
    if (got < 1) return { status: "failed", reason: `nothing sold at ${cents(limit)} (${placed.status})`, checks: c.checks, market_price: bid, order_ids: [placed.id] }

    const price = Number(placed.filled_avg_price ?? limit)
    const avg = Number(position.avg_entry_price)
    const pnl = round2(got * (price - FEE_PER_CONTRACT - (avg + FEE_PER_CONTRACT)))
    const returnPct = avg > 0 ? round2((pnl / (got * (avg + FEE_PER_CONTRACT))) * 100) : null
    const m = await this.market(req.symbol)
    const full = got >= heldQty
    if (full) await ctx.col.plans.deleteOne({ _id: planId(req.symbol, req.outcome) })
    announceFill(ctx.bus, { id: placed.id, symbol: req.symbol, outcome: req.outcome, side: "sell", filled_qty: got, price, qty: heldQty })
    if (full) {
      ctx.bus.emit(
        "position.closed",
        { symbol: req.symbol, outcome: req.outcome, realized_pnl_usd: pnl, return_pct: returnPct, reason: req.reason },
        { summary: `Closed ${side(req.outcome)} on ${m?.title ?? req.symbol} (${req.reason}): ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`, instrument: req.symbol },
      )
    }
    await ctx.alerts
      .success(`Sold ${got} ${side(req.outcome)} on "${m?.title ?? req.symbol}" at ${cents(price)}`, `[paper] ${req.reason}. ${pnl >= 0 ? "Made" : "Lost"} ${money(Math.abs(pnl))}${returnPct !== null ? ` (${returnPct}%)` : ""} after fees.`, {
        path: `/markets/${req.symbol}`,
        key: `sell|${placed.id}`,
      })
      .catch(() => undefined)
    this.hooks.onFill?.()
    return {
      status: "executed",
      reason: `sold ${got}${full ? "" : ` of ${heldQty}`} ${side(req.outcome)} at ${cents(price)} (${req.reason})`,
      checks: c.checks,
      market_price: bid,
      price,
      qty: got,
      notional: round2(got * price),
      order_ids: [placed.id],
    }
  }

  private async doAdjust(req: AdjustRequest): Promise<Outcome> {
    const plan = await this.ctx.col.plans.findOne({ _id: planId(req.symbol, req.outcome) })
    const c = new CheckList()
    c.check("held", !!plan, "a position on record", `no ${side(req.outcome)} position on this market`)
    if (c.failed || !plan) return reject(c)
    const ref = this.ctx.quotes.quote(req.symbol, 5 * MIN)
    const mark = ref ? (req.outcome === "yes" ? ref.yes_bid : ref.yes_ask !== null ? round4(1 - ref.yes_ask) : null) : null
    const tp = req.takeProfit !== null && (mark === null || req.takeProfit > mark) ? req.takeProfit : null
    const stop = req.stop !== null && (mark === null || req.stop < mark) && (tp === null || req.stop < tp) ? req.stop : null
    const notes = [
      req.takeProfit !== null && tp === null ? `take-profit ${cents(req.takeProfit)} isn't above the bid ${cents(mark)}: none` : null,
      req.stop !== null && stop === null ? `stop ${cents(req.stop)} isn't below the bid ${cents(mark)}: none` : null,
    ].filter((x): x is string => x !== null)
    const now = nowOf(this.ctx)
    await this.ctx.col.plans.updateOne(
      { _id: plan._id },
      { $set: { take_profit: tp, stop, updated_at: now, ...(req.probability !== null && req.probability !== undefined ? { probability: req.probability } : {}), ...(req.decider === "agent" ? { last_review_at: now, last_review_price: mark ?? plan.last_review_price } : {}) } },
    )
    return { status: "executed", reason: [`take-profit ${tp !== null ? cents(tp) : "none"}, stop ${stop !== null ? cents(stop) : "none"}`, ...notes].join("; "), checks: c.checks, market_price: mark }
  }

  private async doHold(req: HoldRequest): Promise<Outcome> {
    const plan = await this.ctx.col.plans.findOne({ _id: planId(req.symbol, req.outcome) })
    if (!plan) return { status: "noop", reason: `hold on ${side(req.outcome)}, which isn't held` }
    const ref = this.ctx.quotes.quote(req.symbol, 5 * MIN)
    const mark = ref ? (req.outcome === "yes" ? ref.yes_bid : ref.yes_ask !== null ? round4(1 - ref.yes_ask) : null) : null
    const now = nowOf(this.ctx)
    await this.ctx.col.plans.updateOne(
      { _id: plan._id },
      { $set: { updated_at: now, ...(req.probability !== null && req.probability !== undefined ? { probability: req.probability } : {}), ...(req.decider === "agent" ? { last_review_at: now, last_review_price: mark ?? plan.last_review_price } : {}) } },
    )
    return { status: "noop", reason: "holding", market_price: mark }
  }

  /** Cancels one of the bot's open orders (the owner's command). */
  async cancelOrder(orderId: string): Promise<string> {
    const { ctx } = this
    if (!ctx.alpaca) throw new Error("no Alpaca keys: there are no orders")
    const doc = await ctx.col.orders.findOne({ _id: orderId })
    const order = doc ? null : await ctx.alpaca.getOrder(orderId).catch(() => null)
    const cid = doc?.client_order_id ?? order?.client_order_id
    if (!doc && !order) throw new Error("no order with that id")
    if (!isOurs(cid)) throw new Error("not one of this bot's orders")
    const status = doc?.status ?? order!.status
    if (!isOpenStatus(status)) throw new Error(`the order is already ${status}`)
    await ctx.alpaca.cancelOrder(orderId)
    const fresh = await ctx.alpaca.getOrder(orderId).catch(() => null)
    if (fresh) await saveOrders(ctx.col, [fresh])
    const symbol = doc?.symbol ?? order!.symbol
    ctx.bus.emit("order.canceled", { order_id: orderId, symbol, reason: "canceled by the owner" }, { summary: `Order canceled by the owner: ${symbol}`, instrument: symbol })
    return `canceled ${doc ? `${doc.side} ${doc.qty} ${side(doc.outcome)} ${symbol}` : symbol}`
  }
}
