import { defineTool, type AgentTool } from "@mb/agent/tools"
import { calendarTool, historyTools, recentNews, researchTool, wireTools, type WireToolsDeps } from "@mb/agent/wire-tools"
import { cleanLine, fenceUntrusted } from "@mb/engine-kit/util/text"
import { CATEGORIES, CATEGORY_LABEL, MARKET_TICKER_PATTERN, parseTicker } from "@mb/prediction-core/markets"
import { calibrationCell } from "@mb/prediction-core/models"
import { formatDateTime, formatTime } from "@mb/prediction-core/time"
import type { WireCategory } from "@mb/prediction-core/wire"
import { z } from "zod"
import { bookText, cents, marketDetail, marketLine, pct, type PredictionAgentDeps, bothSides, quoteOf, untilText, yesPrice } from "./book"

/**
 * The prediction agent's tools (docs/plans/PREDICTION.md §4.5), all read-only: its own (the book,
 * finding markets, one market in full with Kalshi's order book, what the models know, the price
 * history, news by market or entity, its past decisions) and the shared ones (@mb/agent/wire-tools:
 * an item, the calendar, the history store, web research).
 *
 * The news engine tags items with entities (team:nfl:kc, person:donald-trump…), not tickers: the
 * news tool takes either and looks up a market's entities.
 */

const HOUR = 3_600_000

const tickerArg = z.string().describe("A market's ticker exactly as listed, e.g. KXNFLGAME-26DEC03KCLAR-LAR.")

/** A ticker or an entity key (team:nfl:kc, person:donald-trump, city:den, asset:btc, org:fed). */
const subjectArg = z.string().describe("A market ticker (KXFED-26DEC-T4.00) or an entity key (team:nfl:kc, person:donald-trump, city:den, asset:btc).")

const isTicker = (s: string) => MARKET_TICKER_PATTERN.test(s) && !s.includes(":")

/** What the shared news, history and item tools read, from the prediction engine. */
export const predictionWireDeps = (d: PredictionAgentDeps): WireToolsDeps<WireCategory> => ({
  // Read when a tool runs: the contract test builds the tools without an engine.
  get col() {
    return d.ctx.col
  },
  price: (s) => (isTicker(s) ? yesPrice(d, s) : null),
  timeLabel: (t) => formatDateTime(t),
  dossierTime: (t) => formatTime(t),
  thresholds: () => d.ctx.settings.current.wire.thresholds,
  get history() {
    return d.history
  },
  noun: { one: "market", many: "markets" },
  symbolArg: subjectArg,
})

/** The entities to search news for: a ticker's, or the entity itself. */
const entitiesFor = (d: PredictionAgentDeps, subject: string) => (isTicker(subject) ? d.entitiesOf(subject.toUpperCase()) : [subject.toLowerCase()])

export const predictionAgentTools = (d: PredictionAgentDeps): AgentTool[] => {
  const wire = predictionWireDeps(d)
  const shared = wireTools(wire)
  const item = shared.find((t) => t.name === "item")!

  return [
    defineTool({
      name: "book",
      description: "your book again (positions, their plans and prices, cash, P&L) and the limits code enforces right now. Args: {}.",
      args: z.object({}),
      run: async () => bookText(d),
    }),
    defineTool({
      name: "find_markets",
      description:
        "markets in the bot's universe matching words in their title, sub-title or event (all words must match), optionally one category and a closing window, busiest first, with both sides' prices and any model's view. Args: {query, category|null, closes_within_hours|null}.",
      args: z.object({
        query: z.string().describe("Words to match, e.g. 'chiefs rams', 'fed december', 'denver high'. Empty: all markets."),
        category: z.enum(CATEGORIES).nullable().describe("One category, or null for all."),
        closes_within_hours: z.number().nullable().describe("Only markets closing within this many hours, or null."),
      }),
      run: async ({ query, category, closes_within_hours }) => {
        const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 1)
        const now = Date.now()
        const hits = d.universe
          .list()
          .filter((m) => (category ? m.category === category : true))
          .filter((m) => (closes_within_hours ? new Date(m.close_time).getTime() - now <= closes_within_hours * HOUR : true))
          .filter((m) => {
            const text = `${m._id} ${m.title} ${m.yes_sub_title ?? ""} ${m.no_sub_title ?? ""} ${m.event_title ?? ""}`.toLowerCase()
            return words.every((w) => text.includes(w))
          })
          .sort((a, b) => Number(b.tradable) - Number(a.tradable) || b.volume_24h - a.volume_24h)
          .slice(0, 15)
        if (!hits.length) return `no market matches "${query}"${category ? ` in ${CATEGORY_LABEL[category]}` : ""}`
        return hits.map((m) => `- ${marketLine(m, quoteOf(d, m._id), now)}${m.tradable ? "" : " [not tradable]"}`).join("\n")
      },
    }),
    defineTool({
      name: "market",
      description:
        "one market in full: its exact question and rules, both sides' prices, Kalshi's order book (the size at each price), the other markets of its event, any model's fair value with its inputs, and how often markets at its price and time to close resolved Yes. Args: {ticker}.",
      args: z.object({ ticker: tickerArg }),
      run: async ({ ticker }) => {
        const symbol = ticker.trim().toUpperCase()
        const m = d.universe.get(symbol)
        if (!m) return `${symbol}: not in the bot's universe (try find_markets)`
        const parts = [await marketDetail(d, m)]
        try {
          const book = await d.quotes.book(symbol)
          const side = (levels: { price: number; size: number }[]) => levels.slice(0, 5).map((l) => `${cents(l.price)}×${Math.round(l.size)}`).join(", ") || "none"
          parts.push(`Kalshi's book: Yes bids ${side(book.yes_bids)}; Yes asks ${side(book.yes_asks)} (a No ask is 1 − a Yes bid).`)
        } catch {
          parts.push("Kalshi's book: unavailable just now.")
        }
        const siblings = d.universe
          .list()
          .filter((x) => x.event_ticker === m.event_ticker && x._id !== symbol)
          .sort((a, b) => (b.yes_bid ?? 0) - (a.yes_bid ?? 0))
          .slice(0, 10)
        if (siblings.length) parts.push(`Other markets of the event ${m.event_ticker}:\n${siblings.map((x) => `- ${marketLine(x, quoteOf(d, x._id))}`).join("\n")}`)
        const mid = yesPrice(d, symbol)
        const cell = mid === null ? null : calibrationCell(await d.calibration(), m.category, (new Date(m.close_time).getTime() - Date.now()) / HOUR, mid)
        if (cell)
          parts.push(
            `Kalshi's history: of ${cell.n} settled markets at about this price and time to close, ${pct(cell.yes_rate)} resolved Yes; buying Yes made ${cents(cell.ev_buy_yes)} and buying No ${cents(cell.ev_buy_no)} a contract after costs.`,
          )
        return fenceUntrusted("market", parts.join("\n"))
      },
    }),
    defineTool({
      name: "model",
      description:
        "what the bot's models know about a market: for games, the sportsbooks' lines and the game's state; for temperatures, the forecast ensemble and the station's reading; for Bitcoin and index levels, the spot price and its volatility. Args: {ticker}.",
      args: z.object({ ticker: tickerArg }),
      run: async ({ ticker }) => {
        const symbol = ticker.trim().toUpperCase()
        const m = d.universe.get(symbol)
        if (!m) return `${symbol}: not in the bot's universe`
        if (!d.models) return "the models are off"
        const text = d.models.explain(m)
        const fair = m.fair ? `fair value ${pct(m.fair.p_yes)} Yes, confidence ${Math.round(m.fair.confidence * 100)}%` : "no fair value"
        return `${symbol}: ${fair}.${text ? `\n${text}` : "\nNo model covers this market."}`
      },
    }),
    defineTool({
      name: "price_history",
      description: "a market's Yes price over the last N hours from Kalshi's candles (hourly; 1-minute for 6 h or less): open, high, low, last, volume and the recent path. Args: {ticker, hours 1-336}.",
      args: z.object({ ticker: tickerArg, hours: z.number().describe("1-336") }),
      run: async ({ ticker, hours }) => {
        const symbol = ticker.trim().toUpperCase()
        const h = Math.min(336, Math.max(1, Math.round(hours)))
        const end = Math.floor(Date.now() / 1000)
        const period = h <= 6 ? 1 : 60
        const candles = await d.kalshi.candles(parseTicker(symbol).series, symbol, end - h * 3600, end, period).catch(() => null)
        if (!candles?.length) return `${symbol}: no candles in the last ${h} h`
        const closes = candles.map((c) => Number(c.price?.close_dollars ?? c.yes_bid?.close_dollars ?? NaN)).filter((x) => Number.isFinite(x))
        if (!closes.length) return `${symbol}: no trades in the last ${h} h`
        const vol = candles.reduce((s, c) => s + Number(c.volume_fp ?? 0), 0)
        const step = Math.max(1, Math.floor(closes.length / 12))
        const path = closes.filter((_, i) => i % step === 0 || i === closes.length - 1).map((x) => cents(x))
        return `${symbol}, last ${h} h: open ${cents(closes[0])}, high ${cents(Math.max(...closes))}, low ${cents(Math.min(...closes))}, last ${cents(closes.at(-1))}; ${Math.round(vol)} contracts traded. Path: ${path.join(" → ")}.`
      },
    }),
    defineTool({
      name: "news",
      description: "what our feeds saw in the last N hours about a market (through the teams, people, places or assets it names), an entity, or the whole market (null), most severe first, with article summaries. Args: {subject|null, hours 1-72}.",
      args: z.object({ subject: subjectArg.nullable(), hours: z.number().describe("1-72") }),
      run: async ({ subject, hours }, tc) => {
        const h = Math.min(72, Math.max(1, hours))
        const entities = subject ? entitiesFor(d, subject) : [null]
        if (!entities.length) return `${subject}: our feeds track no team, person, place or asset for this market`
        const seen = new Set<string>()
        const lines: string[] = []
        for (const e of entities.slice(0, 4)) {
          const news = await recentNews(wire, e, { hours: h, limit: 8 })
          for (const u of news.urls) tc.urls.add(u)
          for (const l of news.lines) {
            const id = l.slice(0, 12)
            if (seen.has(id)) continue
            seen.add(id)
            lines.push(l)
          }
        }
        if (!lines.length) return `no items about ${subject ?? "the market"}${subject && isTicker(subject) ? ` (entities: ${entities.join(", ")})` : ""} in the last ${h} h`
        return fenceUntrusted("wire", lines.slice(0, 12).join("\n"))
      },
    }),
    item,
    defineTool({
      name: "past_decisions",
      description: "the bot's last decisions on a market (yours and the edge core's), with their probabilities of Yes and No and what came of them. Args: {ticker}.",
      args: z.object({ ticker: tickerArg }),
      run: async ({ ticker }) => {
        const symbol = ticker.trim().toUpperCase()
        const decisions = await d.ctx.col.decisions
          .find({ symbol }, { projection: { created_at: 1, action: 1, outcome: 1, status: 1, reason: 1, price: 1, probability: 1, decider: 1, rationale: 1, conviction: 1 } })
          .sort({ created_at: -1 })
          .limit(8)
          .toArray()
        const settled = await d.ctx.col.settlements.find({ symbol }).toArray()
        const lines = decisions.map(
          (x) =>
            `- ${formatDateTime(x.created_at)} ${x.decider === "agent" ? "you" : x.decider}: ${x.action} ${x.outcome ?? ""} at ${cents(x.price)} (${x.outcome ? bothSides(x.outcome, x.probability) : `p ${pct(x.probability)}`}${x.conviction ? `, conviction ${x.conviction}/10` : ""}; ${x.status}${x.reason ? `: ${cleanLine(x.reason, 100)}` : ""}): ${cleanLine(x.rationale, 160)}`,
        )
        for (const s of settled) lines.push(`- settled ${s.result.toUpperCase()}: ${s.outcome} ${s.won ? "won" : "lost"}, P&L $${s.pnl_usd}`)
        return lines.join("\n") || `no decisions on ${symbol} yet`
      },
    }),
    calendarTool((t) => formatDateTime(t)),
    ...historyTools(wire, 7).filter((t) => t.name === "history"),
    researchTool(d.research ?? null, () => d.ctx.settings.current.agent.model),
  ]
}

/** Closing soon, for the observers: held markets closing within `hours`. */
export const closingSoon = (d: PredictionAgentDeps, hours: number, now = Date.now()) =>
  d.held().filter((h) => h.close_time && new Date(h.close_time).getTime() - now <= hours * HOUR && new Date(h.close_time).getTime() > now)

export { untilText }
