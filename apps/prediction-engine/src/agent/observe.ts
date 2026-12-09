import type { Wake } from "@mb/agent/queue"
import { briefNews } from "@mb/agent/wire-tools"
import { BOOK_SUBJECT, MARKET_SUBJECT, OWNER_SUBJECT, type Observation } from "@mb/core/agent"
import { CATEGORY_LABEL, MARKET_TICKER_PATTERN, type MarketDoc } from "@mb/prediction-core/markets"
import type { ReviewCandidate } from "../bot/core"
import { bookText, cents, marketDetail, marketLine, pct, type PredictionAgentDeps, quoteOf } from "./book"
import { predictionWireDeps } from "./tools"

/**
 * What wakes the prediction agent besides news (docs/plans/PREDICTION.md §4.5), checked by code as
 * the data arrives:
 *
 *   core          a model edge the core won't take alone (low confidence, or bigger than
 *                 `edge.review_above`): P1, about the market
 *   digest        every `schedule.digest_hours`, the busiest tradable markets no model covers: P3
 *   quiet time    a P2 review once nothing has woken the agent for `agent.sweep_minutes`
 *
 * Nothing wakes it about a position it holds (a move, a game's start, the close): a position is held
 * until its market settles, or the cut-loss rule sells it without the agent (../bot/cut-loss.ts), so
 * there is nothing to decide about one (the owner's rules of 2026-12-03 and 2026-12-08). News comes from the wire policy's observe hook (engine.ts), around the clock: its
 * subjects are entities (team:nfl:kc), and the brief shows each entity's markets.
 */

const MIN = 60_000
const HOUR = 60 * MIN
/** How many markets an entity's brief section lists. */
const ENTITY_MARKETS = 8

const isTicker = (s: string) => MARKET_TICKER_PATTERN.test(s) && !s.includes(":")

export class PredictionObserver {
  private last = { sweep: Date.now(), digest: Date.now() }

  constructor(
    private readonly d: PredictionAgentDeps,
    private readonly observe: (o: Observation) => void,
    /** When the agent's last episode finished (0: none yet), for the quiet-time review. */
    private readonly lastEpisodeAt: () => number = () => 0,
  ) {}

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
        summary: `Quiet-time review: nothing has woken you for ${Math.round((t - quietSince) / MIN)} min. Look for what nothing else woke you for: a market where you know more than the price.`,
        refs: {},
        at: now,
      })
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
