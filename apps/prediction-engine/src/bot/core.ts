import { errorMessage } from "@mb/engine-kit/log"
import type { EventOutcome } from "@mb/prediction-core/alpaca"
import type { FairValue, MarketDoc, ModelName, Quote } from "@mb/prediction-core/markets"
import { MODEL_LABEL, outcomeProb, round4, yesMid } from "@mb/prediction-core/markets"
import { bestEdge } from "@mb/prediction-core/models"
import type { AnyBulkWriteOperation } from "mongodb"
import type { FairValueModel } from "../market/universe"
import { levelAssetClass } from "../models/levels"
import { type EngineContext, nowOf } from "./context"
import type { Execution } from "./execute"
import { cents, edgeCents, pct, side } from "./format"
import { recordForecast, type Skill, skillGate, sourceSkill } from "./ledger"

/**
 * The edge core's runner (docs/plans/PREDICTION.md §4.4), once a minute, never while an agent
 * episode runs:
 *
 *   1. fair values: every tradable or held market a model covers, priced afresh from the models'
 *      cached feeds (cheap), with the better side's edge at the latest quote; kept on the market
 *      (memory, and the collection when it moved) for the Markets page and the watch set
 *   2. its positions' probabilities, kept on their plans (the dashboard, the agent's book). It never
 *      sells on its model: a position is held until its market settles, or until the cut-loss rule
 *      (./cut-loss.ts) sells it once the market has all but ruled it out. Until 2026-12-03 it sold
 *      when the model turned against a position; that morning it sold seven S&P 500 and Nasdaq-100
 *      positions at the bid minutes after buying them, $1,822 lost, often below what its own model
 *      said they were worth (No at 6¢ that it valued at 17%), and the owner ruled it out. All seven
 *      lost at settlement: the sales got back $808 that holding would have lost too.
 *   3. entries: an edge of at least `edge.core_min` after the fee from a model with at least
 *      `core.min_confidence`, whose track record passes the skill gate (./ledger.ts), best edge
 *      first, a few a pass, each through the one execution path (every risk rule, a limit at the
 *      touch with `ioc`). An edge the core won't take alone goes to the agent instead (`onReview`,
 *      and `reviews` for its observers): a model below `core.min_confidence`, or an edge above
 *      `edge.review_above`, which usually means the model missed something. A model left out of
 *      `core.models`, and the volatility model on the S&P 500 and the Nasdaq-100 while
 *      `models.levels.index_entries` is off, only records forecasts to be scored first (`shadow`).
 *
 * A market tried and refused isn't tried again for 15 minutes. Every attempt is a `decisions`
 * document (trigger_kind "core"), and what it saw is streamed as `model.edge` (owner-visible audit,
 * at most once per market per half hour unless it acted).
 */

const MIN = 60_000
/** A refused or unfilled market waits this long before the core tries it again. */
const RETRY_MS = 15 * MIN
/** A model's skill is read again after this long. */
const SKILL_TTL_MS = 10 * MIN
/** A model the core doesn't trade records a forecast per market at most this often. */
const SHADOW_MS = 6 * 60 * MIN
/** `model.edge` for a market that wasn't acted on, at most once per this. */
const EDGE_EVENT_MS = 30 * MIN
/** Fair-value moves smaller than this aren't written back to the collection. */
const WRITE_STEP = 0.005

export type ReviewCandidate = {
  ticker: string
  title: string
  model: ModelName
  p_yes: number
  confidence: number
  outcome: EventOutcome
  price: number
  edge: number
  /** Why the core handed it over. */
  reason: string
  fair: FairValue
  at: Date
}

export type CoreDeps = {
  models: FairValueModel | null
  exec: Pick<Execution, "enter"> & Partial<Pick<Execution, "alpacaClosed">>
  universe: { list(): MarketDoc[]; get(ticker: string): MarketDoc | undefined; update(ticker: string, fields: Partial<MarketDoc>): void }
  /** An agent episode is deciding: the core waits for it. */
  busy: () => boolean
  /** A model edge the core won't take alone (over `edge.review_above`): the agent's to review. */
  onReview?: (c: ReviewCandidate) => void
  /** Entries tried per pass (default 3). */
  maxEntriesPerPass?: number
}

type Priced = { m: MarketDoc; fair: FairValue; q: Pick<Quote, "yes_bid" | "yes_ask">; edge: ReturnType<typeof bestEdge> }

export type CorePass = { at: Date; priced: number; candidates: number; entries: number; notes: string[] }

export class EdgeCore {
  /** Recent edges handed to the agent, newest last (its observers read them). */
  readonly reviews: ReviewCandidate[] = []
  /** While a pass runs. */
  acting = false
  lastPass: CorePass | null = null
  private readonly retryAt = new Map<string, number>()
  private readonly reviewed = new Map<string, number>()
  private readonly shadowed = new Map<string, number>()
  private readonly edgeEvents = new Map<string, number>()
  /** `${model}:${category}` → its skill, read at `at`. */
  private readonly skills = new Map<string, { at: number; skill: Skill }>()

  constructor(
    private readonly ctx: EngineContext,
    private readonly d: CoreDeps,
  ) {}

  /** Called every minute. */
  async tick(now = nowOf(this.ctx)): Promise<CorePass | null> {
    if (this.acting || this.d.busy() || !this.d.models) return null
    this.acting = true
    try {
      const priced = await this.price(now)
      const pass: CorePass = { at: now, priced: priced.size, candidates: 0, entries: 0, notes: [] }
      // Outside Alpaca's hours nothing could fill: the core keeps pricing (the dashboard, the agent's
      // tools) and tries no order, rather than recording a refusal every minute.
      const closed = (await this.d.exec.alpacaClosed?.(now)) ?? null
      await this.track(priced)
      if (this.ctx.settings.current.core.enabled && !closed) await this.entries(priced, now, pass)
      this.lastPass = pass
      if (pass.notes.length) this.ctx.log.info("edge core", { notes: pass.notes.slice(0, 20) })
      return pass
    } finally {
      this.acting = false
    }
  }

  /** Fair values and edges for every tradable or held market a model covers. */
  private async price(now: Date): Promise<Map<string, Priced>> {
    const { ctx, d } = this
    const held = new Set((await ctx.col.plans.find({}, { projection: { symbol: 1 } }).toArray()).map((p) => p.symbol))
    const out = new Map<string, Priced>()
    const writes: AnyBulkWriteOperation<MarketDoc>[] = []
    for (const m of d.universe.list()) {
      if (!m.tradable && !held.has(m._id)) continue
      if (m.result) continue
      let fair: FairValue | null = null
      try {
        fair = d.models!.price(m, now)
      } catch (error) {
        ctx.log.debug("model price failed", { ticker: m._id, error: errorMessage(error) })
      }
      const q = ctx.quotes.quote(m._id, 2 * MIN) ?? m
      const e = fair && Number.isFinite(fair.p_yes) ? bestEdge(fair.p_yes, q) : null
      const edge = e ? { outcome: e.outcome, edge: round4(e.edge), price: e.price } : null
      const moved = (a: number | null | undefined, b: number | null | undefined) => (a === null || a === undefined) !== (b === null || b === undefined) || Math.abs((a ?? 0) - (b ?? 0)) >= WRITE_STEP
      if (moved(m.fair?.p_yes, fair?.p_yes) || moved(m.edge?.edge, edge?.edge) || m.edge?.outcome !== edge?.outcome) {
        writes.push({ updateOne: { filter: { _id: m._id }, update: { $set: { fair, edge } } } })
      }
      d.universe.update(m._id, { fair, edge })
      if (fair) out.set(m._id, { m, fair, q, edge: e })
    }
    if (writes.length) await ctx.col.markets.bulkWrite(writes, { ordered: false }).catch((e) => ctx.log.warn("saving fair values failed", { error: errorMessage(e) }))
    return out
  }

  /** Each core position's probability now, on its plan. Nothing is sold: the position waits for its settlement. */
  private async track(priced: Map<string, Priced>) {
    const { ctx } = this
    for (const plan of await ctx.col.plans.find({ book: "core" }).toArray()) {
      const x = priced.get(plan.symbol)
      if (!x) continue
      const p = round4(outcomeProb(x.fair.p_yes, plan.outcome))
      if (p !== plan.probability) await ctx.col.plans.updateOne({ _id: plan._id }, { $set: { probability: p } })
    }
  }

  /** A model's skill on one category (the volatility model's crypto and index markets are judged apart). */
  private async skill(model: ModelName, category: MarketDoc["category"], now: number): Promise<Skill> {
    const key = `${model}:${category}`
    const hit = this.skills.get(key)
    if (hit && now - hit.at < SKILL_TTL_MS) return hit.skill
    const skill = await sourceSkill(this.ctx.col, model, this.ctx.settings.current.core.skill_window, category)
    this.skills.set(key, { at: now, skill })
    return skill
  }

  private edgeEvent(x: Priced, acted: boolean, reason: string | null, now: number) {
    if (!x.edge) return
    if (!acted && (this.edgeEvents.get(x.m._id) ?? 0) > now) return
    this.edgeEvents.set(x.m._id, now + EDGE_EVENT_MS)
    if (this.edgeEvents.size > 5_000) for (const [k, v] of this.edgeEvents) if (v < now) this.edgeEvents.delete(k)
    this.ctx.bus.emit(
      "model.edge",
      { symbol: x.m._id, model: x.fair.model, p_yes: round4(x.fair.p_yes), outcome: x.edge.outcome, price: x.edge.price, edge: round4(x.edge.edge), confidence: round4(x.fair.confidence), acted, reason },
      { summary: `${x.m.title}: ${MODEL_LABEL[x.fair.model]} ${pct(x.fair.p_yes)} Yes vs ${side(x.edge.outcome)} at ${cents(x.edge.price)} (${edgeCents(x.edge.edge)})${reason ? `: ${reason}` : ""}`, level: acted ? "info" : "debug", instrument: x.m._id, visibility: "owner" },
    )
  }

  private async entries(priced: Map<string, Priced>, now: Date, pass: CorePass) {
    const { ctx, d } = this
    const s = ctx.settings.current
    const t = now.getTime()
    const held = new Set((await ctx.col.plans.find({}, { projection: { symbol: 1 } }).toArray()).map((p) => p.symbol))
    const enabled = (model: ModelName) => model === "agent" || s.models[model].enabled
    const candidates = [...priced.values()]
      .filter((x) => x.m.tradable && x.edge && x.edge.edge >= s.edge.core_min - 1e-9 && enabled(x.fair.model) && !held.has(x.m._id))
      .sort((a, b) => b.edge!.edge - a.edge!.edge)
    pass.candidates = candidates.length
    let tries = 0
    for (const x of candidates) {
      const e = x.edge!
      // An unproven model (left out of core.models) only records forecasts, and its edges don't wake
      // the agent either: on 2026-12-03 the weather model's biggest edges were its own mistakes.
      if (x.fair.model !== "agent" && !s.core.models.includes(x.fair.model)) {
        await this.shadow(x, now, `the core doesn't trade the ${x.fair.model} model yet (core.models): forecast recorded to score it`)
        continue
      }
      // The S&P 500 and the Nasdaq-100 likewise, until their forecasts beat the market (models.levels.index_entries).
      if (x.fair.model === "levels" && !s.models.levels.index_entries && levelAssetClass(x.m.series_ticker) === "index") {
        await this.shadow(x, now, "the core doesn't trade the S&P 500 and Nasdaq-100 yet (models.levels.index_entries): forecast recorded to score it")
        continue
      }
      if (x.fair.confidence < s.core.min_confidence) {
        this.review(x, `the model's confidence ${Math.round(x.fair.confidence * 100)}% is below the core's ${Math.round(s.core.min_confidence * 100)}%`, now)
        this.edgeEvent(x, false, `confidence ${round4(x.fair.confidence)} below ${s.core.min_confidence}: handed to the agent`, t)
        continue
      }
      if (e.edge > s.edge.review_above) {
        this.review(x, `an edge of ${edgeCents(e.edge)} is over ${edgeCents(s.edge.review_above)}: the model may have missed something`, now)
        this.edgeEvent(x, false, "over edge.review_above: handed to the agent", t)
        continue
      }
      if ((this.retryAt.get(x.m._id) ?? 0) > t) continue
      const gate = skillGate(s.core, await this.skill(x.fair.model, x.m.category, t))
      if (gate) {
        this.edgeEvent(x, false, `skill gate: ${gate}`, t)
        continue
      }
      if (tries >= (d.maxEntriesPerPass ?? 3)) break
      tries += 1
      const p = outcomeProb(x.fair.p_yes, e.outcome)
      const evidence = Object.entries(x.fair.inputs)
        .filter(([, v]) => v !== null && v !== "")
        .slice(0, 6)
        .map(([k, v]) => `${k}: ${v}`)
      const dec = await d.exec.enter({
        symbol: x.m._id,
        outcome: e.outcome,
        probability: round4(p),
        decider: "core",
        model: x.fair.model,
        thesis: `${MODEL_LABEL[x.fair.model]}: ${pct(p)} for ${side(e.outcome)}, which Kalshi sells at ${cents(e.price)}: ${edgeCents(e.edge)} after the fee (confidence ${Math.round(x.fair.confidence * 100)}%).`,
        evidence,
        triggerKind: "core",
      })
      const acted = dec.status === "executed"
      this.edgeEvent(x, acted, dec.reason, t)
      pass.notes.push(`${x.m._id} ${e.outcome}: ${dec.status}${dec.reason ? ` (${dec.reason})` : ""}`)
      if (acted) pass.entries += 1
      else this.retryAt.set(x.m._id, t + RETRY_MS)
    }
    if (this.retryAt.size > 5_000) for (const [k, v] of this.retryAt) if (v < t) this.retryAt.delete(k)
  }

  /**
   * A model the core doesn't trade yet (core.models): its edge is recorded as a forecast, at most
   * once per market every SHADOW_MS, and scored at resolution like any other, so the Analytics page
   * shows whether it beats the market before it's trusted with money.
   */
  private async shadow(x: Priced, now: Date, reason: string) {
    const t = now.getTime()
    if ((this.shadowed.get(x.m._id) ?? 0) > t) return
    this.shadowed.set(x.m._id, t + SHADOW_MS)
    if (this.shadowed.size > 5_000) for (const [k, v] of this.shadowed) if (v < t) this.shadowed.delete(k)
    this.edgeEvent(x, false, reason, t)
    try {
      await recordForecast(
        this.ctx.col,
        { symbol: x.m._id, event_ticker: x.m.event_ticker, category: x.m.category, source: x.fair.model, decision_id: null, p_yes: round4(x.fair.p_yes), market_p_yes: yesMid(x.q as Quote), close_time: x.m.close_time },
        now,
      )
    } catch (error) {
      this.ctx.log.warn("recording a shadow forecast failed", { ticker: x.m._id, error: errorMessage(error) })
    }
  }

  /** Hands an edge to the agent: once per market per hour. */
  private review(x: Priced, reason: string, now: Date) {
    const t = now.getTime()
    if ((this.reviewed.get(x.m._id) ?? 0) > t) return
    this.reviewed.set(x.m._id, t + 60 * MIN)
    const c: ReviewCandidate = { ticker: x.m._id, title: x.m.title, model: x.fair.model, p_yes: x.fair.p_yes, confidence: x.fair.confidence, outcome: x.edge!.outcome, price: x.edge!.price, edge: x.edge!.edge, reason, fair: x.fair, at: now }
    this.reviews.push(c)
    if (this.reviews.length > 50) this.reviews.splice(0, this.reviews.length - 50)
    try {
      this.d.onReview?.(c)
    } catch (error) {
      this.ctx.log.warn("handing an edge to the agent failed", { ticker: x.m._id, error: errorMessage(error) })
    }
  }
}
