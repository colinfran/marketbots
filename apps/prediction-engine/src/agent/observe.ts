import type { Wake } from "@mb/agent/queue"
import { briefNews } from "@mb/agent/wire-tools"
import { BOOK_SUBJECT, MARKET_SUBJECT, OWNER_SUBJECT, type Observation } from "@mb/core/agent"
import { errorMessage } from "@mb/engine-kit/log"
import { CATEGORY_LABEL, markOf, MARKET_TICKER_PATTERN, sellPrice, type MarketDoc } from "@mb/prediction-core/markets"
import type { QuoteMove } from "../market/quotes"
import type { ReviewCandidate } from "../bot/core"
import { bookText, cents, marketDetail, marketLine, pct, type PredictionAgentDeps, quoteOf, untilText } from "./book"
import { predictionWireDeps } from "./tools"

/**
 * What wakes the prediction agent besides news (docs/plans/PREDICTION.md §4.5), checked by code as
 * the data arrives:
 *
 *   every poll    a held market's side moving `schedule.trigger_move` (8 points) since the agent's
 *                 last review of it: against the position P0, for it P2; again at every further step
 *   core          a model edge the core won't take alone (low confidence, or bigger than
 *                 `edge.review_above`): P1, about the market
 *   each minute   a held game starting within 15 minutes, a held market `schedule.close_warning_hours`
 *                 from its close: P2, once each
 *   digest        every `schedule.digest_hours`, the busiest tradable markets no model covers: P3
 *   quiet time    a P2 review once nothing has woken the agent for `agent.sweep_minutes`
 *
 * News comes from the wire policy's observe hook (engine.ts), around the clock: its subjects are
 * entities (team:nfl:kc), and the brief shows each entity's markets.
 */

const MIN = 60_000
const HOUR = 60 * MIN
/** How many markets an entity's brief section lists. */
const ENTITY_MARKETS = 8

const isTicker = (s: string) => MARKET_TICKER_PATTERN.test(s) && !s.includes(":")

export class PredictionObserver {
  private last = { minute: 0, sweep: Date.now(), digest: Date.now() }
  private readonly done = new Set<string>()
  private readonly steps = new Map<string, number>()

  constructor(
    private readonly d: PredictionAgentDeps,
    private readonly observe: (o: Observation) => void,
    /** When the agent's last episode finished (0: none yet), for the quiet-time review. */
    private readonly lastEpisodeAt: () => number = () => 0,
  ) {}

  /** Each key once (a close warning per position, a game start). */
  private once(key: string) {
    if (this.done.has(key)) return false
    this.done.add(key)
    if (this.done.size > 2_000) this.done.delete(this.done.values().next().value!)
    return true
  }

  /** The outcome's price at the agent's last review of a held position (else its entry). */
  private reviewPrice(key: string, entry: number) {
    return this.d.reviews.get(key)?.price ?? entry
  }

  /** Every watch-set poll: a held position's side moving `trigger_move` since the last review wakes the agent. */
  onMoves(moves: readonly QuoteMove[], now = new Date()) {
    const step = this.d.ctx.settings.current.schedule.trigger_move
    const byTicker = new Map(moves.map((m) => [m.ticker, m]))
    for (const h of this.d.held()) {
      const mv = byTicker.get(h.symbol)
      if (!mv) continue
      const price = sellPrice(mv.quote, h.outcome) ?? markOf(mv.quote, h.outcome)
      if (price === null) continue
      const key = `${h.symbol}:${h.outcome}`
      const ref = this.reviewPrice(key, h.avg_price)
      const change = price - ref
      const steps = Math.trunc(Math.abs(change) / step)
      if (steps < 1 || steps <= (this.steps.get(key) ?? 0)) continue
      this.steps.set(key, steps)
      const against = change < 0
      this.observe({
        id: `move:${key}:${against ? "down" : "up"}:${steps}`,
        subject: h.symbol,
        kind: "price",
        priority: against ? 0 : 2,
        salience: Math.min(100, Math.round(40 + Math.abs(change) * 200)),
        summary: `${h.outcome.toUpperCase()} on "${h.title}" is ${cents(price)}, ${against ? "down" : "up"} ${Math.round(Math.abs(change) * 100)} points since your last review (${cents(ref)}). You hold ${h.qty}.`,
        refs: { symbol: h.symbol },
        at: now,
      })
    }
  }

  /** The agent decided about a position: moves count from here. */
  reviewed(symbol: string, outcome: "yes" | "no", price: number | null, at = new Date()) {
    if (price === null) return
    const key = `${symbol}:${outcome}`
    this.d.reviews.set(key, { price, at })
    this.steps.delete(key)
  }

  /** A model edge the core handed over. */
  onReview(c: ReviewCandidate) {
    this.observe({
      id: `edge:${c.ticker}:${c.outcome}:${Math.round(c.edge * 100)}`,
      subject: c.ticker,
      kind: "setup",
      priority: 1,
      salience: Math.min(100, Math.round(50 + c.edge * 200)),
      summary: `The ${c.model} model prices "${c.title}" at ${pct(c.p_yes)} Yes (confidence ${Math.round(c.confidence * 100)}%): buying ${c.outcome} at ${cents(c.price)} would have ${cents(c.edge)} of edge after fees. The core didn't take it: ${c.reason}. Check whether the model is right (a wrong match, stale data, news it can't see) before you trade it.`,
      refs: { symbol: c.ticker },
      at: c.at,
    })
  }

  async tick(now: Date) {
    const t = now.getTime()
    const s = this.d.ctx.settings.current
    if (t - this.last.minute >= MIN) {
      this.last.minute = t
      this.calendar(now)
    }
    if (s.schedule.digest_hours > 0 && t - this.last.digest >= s.schedule.digest_hours * HOUR) {
      this.last.digest = t
      this.digest(now)
    }
    const quietSince = Math.max(this.last.sweep, this.lastEpisodeAt())
    if (t - quietSince >= s.agent.sweep_minutes * MIN) {
      this.last.sweep = t
      this.observe({
        id: `sweep:${t}`,
        subject: BOOK_SUBJECT,
        kind: "sweep",
        priority: 2,
        salience: 30,
        summary: `Quiet-time review: nothing has woken you for ${Math.round((t - quietSince) / MIN)} min. Check your book (anything to sell or protect?) and anything nothing else woke you for.`,
        refs: {},
        at: now,
      })
    }
  }

  /** Held games about to start, held markets about to close. */
  private calendar(now: Date) {
    const t = now.getTime()
    const warn = this.d.ctx.settings.current.schedule.close_warning_hours * HOUR
    for (const h of this.d.held()) {
      const m = this.d.universe.get(h.symbol)
      const starts = m?.occurs_at ? new Date(m.occurs_at).getTime() : null
      if (m?.category === "sports" && starts && starts - t <= 15 * MIN && starts > t && this.once(`start:${h.symbol}`)) {
        this.observe({
          id: `start:${h.symbol}`,
          subject: h.symbol,
          kind: "calendar",
          priority: 2,
          salience: 45,
          summary: `The game behind "${h.title}" starts ${untilText(starts, t)}: your last look before it's under way (lineups, late injuries, the line).`,
          refs: { symbol: h.symbol },
          at: now,
        })
      }
      const closes = h.close_time ? new Date(h.close_time).getTime() : null
      if (warn > 0 && closes && closes - t <= warn && closes > t && this.once(`close:${h.symbol}`)) {
        this.observe({
          id: `close:${h.symbol}`,
          subject: h.symbol,
          kind: "calendar",
          priority: 2,
          salience: 40,
          summary: `"${h.title}" closes ${untilText(closes, t)}: hold to settlement or sell at the bid (${cents(markOf(quoteOf(this.d, h.symbol) ?? { yes_bid: null, yes_ask: null, last: null }, h.outcome))}).`,
          refs: { symbol: h.symbol },
          at: now,
        })
      }
    }
  }

  /** The busiest tradable markets no model covers, in the categories the bot trades. */
  private digest(now: Date) {
    const held = new Set(this.d.held().map((h) => h.symbol))
    const top = this.d.universe
      .list()
      .filter((m) => m.tradable && !m.fair && !held.has(m._id) && m.category !== "mentions")
      .sort((a, b) => b.volume_24h - a.volume_24h)
      .slice(0, 8)
    if (!top.length) return
    this.observe({
      id: `digest:${now.getTime()}`,
      subject: MARKET_SUBJECT,
      kind: "sweep",
      priority: 3,
      salience: 25,
      summary: `Digest: the busiest markets no model covers. Look into one or two where you can know more than the price (news, research), or none:\n${top.map((m) => `- ${marketLine(m, quoteOf(this.d, m._id), now.getTime())}`).join("\n")}`,
      refs: {},
      at: now,
    })
  }

  /** onMoves for the engine's callback: never throws. */
  moves(moves: readonly QuoteMove[]) {
    try {
      this.onMoves(moves)
    } catch (e) {
      this.d.ctx.log.warn("agent move observations failed", { error: errorMessage(e) })
    }
  }
}

/** The SUBJECT section of a brief: a market in full, or an entity with its markets. */
const subjectSection = async (d: PredictionAgentDeps, subject: string): Promise<{ text: string; urls: string[] }> => {
  const wire = predictionWireDeps(d)
  if (isTicker(subject)) {
    const m = d.universe.get(subject)
    if (!m) return { text: `SUBJECT ${subject}: not in the bot's universe (closed or filtered out).`, urls: [] }
    const entities = d.entitiesOf(subject).slice(0, 2)
    const news = await Promise.all(entities.map((e) => briefNews(wire, e)))
    return {
      text: [`SUBJECT ${subject}`, await marketDetail(d, m), ...(entities.length ? news.map((n, i) => `${entities[i]}:\n${n.text}`) : ["- news: the market names no entity our feeds track"])].join("\n"),
      urls: news.flatMap((n) => n.urls),
    }
  }
  if (subject.includes(":")) {
    const held = new Set(d.held().map((h) => h.symbol))
    const markets = d
      .marketsOf(subject)
      .map((t) => d.universe.get(t))
      .filter((m): m is MarketDoc => !!m)
      .sort((a, b) => Number(held.has(b._id)) - Number(held.has(a._id)) || b.volume_24h - a.volume_24h)
      .slice(0, ENTITY_MARKETS)
    const news = await briefNews(wire, subject)
    return {
      text: [
        `SUBJECT ${subject}`,
        markets.length ? `Its markets (held first, then busiest):\n${markets.map((m) => `- ${held.has(m._id) ? "[HELD] " : ""}${marketLine(m, quoteOf(d, m._id))} (${CATEGORY_LABEL[m.category]})`).join("\n")}` : "- No open market in the universe names it.",
        news.text,
      ].join("\n"),
      urls: news.urls,
    }
  }
  return { text: "", urls: [] }
}

/** The brief: why it woke, the book and limits, and a SUBJECT section for the wake-up's subject. */
export const predictionBrief = async (d: PredictionAgentDeps, wake: Wake): Promise<{ text: string; urls: string[] }> => {
  const parts = [await bookText(d)]
  const urls: string[] = []
  if (wake.subject !== MARKET_SUBJECT && wake.subject !== BOOK_SUBJECT && wake.subject !== OWNER_SUBJECT) {
    const s = await subjectSection(d, wake.subject)
    if (s.text) parts.push(s.text)
    urls.push(...s.urls)
  }
  // Every other market an observation names (an owner's review of several, a digest) gets a short line.
  const refs = [...new Set(wake.observations.map((o) => o.refs?.symbol).filter((x): x is string => !!x && x !== wake.subject && isTicker(x)))].slice(0, 5)
  for (const t of refs) {
    const m = d.universe.get(t)
    if (m) parts.push(`ALSO: ${marketLine(m, quoteOf(d, t))}`)
  }
  return { text: parts.join("\n\n"), urls }
}
