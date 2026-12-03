import { errorMessage, type Logger } from "@mb/engine-kit/log"
import type { FeedHealth } from "@mb/prediction-core/db"
import type { Category, FairValue, MarketDoc } from "@mb/prediction-core/markets"
import { bestEdge } from "@mb/prediction-core/models"
import type { Settings } from "@mb/prediction-core/settings"
import type { AnyBulkWriteOperation } from "mongodb"
import type { EventBus } from "../bus/event-bus"
import type { Collections } from "../db/mongo"
import type { Kalshi } from "../kalshi/client"
import { type EventInfo, isPlainBinary, kalshiCategory, type SeriesInfo, toMarketDoc, untradableReason } from "./markets"

/**
 * The universe (docs/plans/PREDICTION.md §4.3): every `universe.refresh_minutes`, Kalshi's open
 * markets (about 61 pages of 1,000, without combos), filtered to what the bot may trade, with each
 * market's entities (the news engine's symbols), the models' fair value and the better side's edge,
 * kept in the `markets` collection (the dashboard's Markets page) and in memory (everyone else).
 *
 * Kept: the tradable markets, and the ones the bot holds, has orders on or the agent watches
 * ("tracked", whatever the filters say). A market that leaves the open list or fails a filter stays
 * in the collection until its TTL (a week after its close), marked not tradable.
 *
 * Reference data: Kalshi's series list (category and tags, once a day), its open events (titles,
 * every hour) and Alpaca's listed series (once a day, with the broker's keys). A failure keeps the
 * last copy; the universe never stops for it.
 */

/** What the news engine's entity parser reads from a market (src/wire/entities.ts). */
export type EntityInput = {
  ticker: string
  event_ticker: string
  series_ticker: string
  category: Category
  tags: string[]
  title: string
  yes_sub_title: string | null
  no_sub_title: string | null
  event_title: string | null
  rules: string | null
}

/** The fair-value models (src/models), as the universe and the edge core use them. */
export type FairValueModel = {
  /** Tells the feeds what the universe needs, after each refresh (`held`: the tickers the bot holds). */
  want(markets: MarketDoc[], held?: string[]): void
  /** Synchronous and cheap: the model's fair value from cached feed data, or null. */
  price(m: MarketDoc, now?: Date): FairValue | null
}

export type UniverseStats = { markets: number; tradable: number; modeled: number; with_edge: number; last_universe_at: Date | null; last_error: string | null }

export type UniverseDeps = {
  kalshi: Pick<Kalshi, "openMarketPages" | "series" | "openEventPages">
  /** Alpaca's listed series; null without the broker's keys (every series then passes that filter). */
  alpacaSeries?: (() => Promise<string[]>) | null
  col: Pick<Collections, "markets">
  bus: Pick<EventBus, "emit">
  log: Logger
  settings: () => Settings
  entitiesOf: (m: EntityInput) => string[]
  /** The news engine's entity index, rebuilt from the universe on every refresh; a market's entities come from it (it knows each event's opponents too). */
  entityIndex?: { setMarkets(markets: EntityInput[]): void; entitiesOfTicker?(ticker: string): string[] } | null
  models?: FairValueModel | null
  /** Tickers kept whatever the filters say: held, with open orders, watched by the agent. */
  tracked: () => string[]
  /** The tickers the bot holds (the models price them in play too). */
  held?: () => string[]
  now?: () => Date
}

const HOUR = 3_600_000
const SERIES_EVERY_MS = 24 * HOUR
const EVENTS_EVERY_MS = HOUR
const WRITE_BATCH = 1_000

export const entityInput = (m: MarketDoc): EntityInput => ({
  ticker: m._id,
  event_ticker: m.event_ticker,
  series_ticker: m.series_ticker,
  category: m.category,
  tags: m.tags,
  title: m.title,
  yes_sub_title: m.yes_sub_title,
  no_sub_title: m.no_sub_title,
  event_title: m.event_title,
  rules: m.rules,
})

/** The model's view of a market and the better side's edge at its current quote. */
export const priceMarket = (models: FairValueModel | null | undefined, m: MarketDoc, now: Date, log?: Logger): Pick<MarketDoc, "fair" | "edge"> => {
  if (!models) return { fair: null, edge: null }
  let fair: FairValue | null = null
  try {
    fair = models.price(m, now)
  } catch (error) {
    log?.debug("model price failed", { ticker: m._id, error: errorMessage(error) })
  }
  if (!fair || !Number.isFinite(fair.p_yes)) return { fair: null, edge: null }
  const e = bestEdge(fair.p_yes, m)
  return { fair, edge: e ? { outcome: e.outcome, edge: Math.round(e.edge * 10_000) / 10_000, price: e.price } : null }
}

export class Universe {
  private markets = new Map<string, MarketDoc>()
  private series = new Map<string, SeriesInfo>()
  private events = new Map<string, EventInfo>()
  private alpacaListed: Set<string> | null = null
  private seriesAt = 0
  private eventsAt = 0
  private alpacaAt = 0
  private running: Promise<UniverseStats> | null = null
  private readonly now: () => Date
  stats: UniverseStats = { markets: 0, tradable: 0, modeled: 0, with_edge: 0, last_universe_at: null, last_error: null }

  constructor(private readonly d: UniverseDeps) {
    this.now = d.now ?? (() => new Date())
  }

  /** A market in the universe (tradable or tracked), from memory. */
  get(ticker: string): MarketDoc | undefined {
    return this.markets.get(ticker)
  }

  list(): MarketDoc[] {
    return [...this.markets.values()]
  }

  /** Alpaca's listed series, once read (null without the broker or before the first read). */
  get alpacaSeries(): ReadonlySet<string> | null {
    return this.alpacaListed
  }

  /** The universe's health for the heartbeat. */
  health(): FeedHealth {
    const s = this.stats
    return {
      state: s.last_error ? (s.last_universe_at ? "degraded" : "down") : s.last_universe_at ? "ok" : "unknown",
      last_ok_at: s.last_universe_at,
      last_error: s.last_error,
    }
  }

  /** Changes a market in memory (the watch set's quotes, the core's fair values). */
  update(ticker: string, fields: Partial<MarketDoc>) {
    const m = this.markets.get(ticker)
    if (m) Object.assign(m, fields)
  }

  /** Adds a market to memory (one the bot came to hold or order outside the universe). */
  put(m: MarketDoc) {
    this.markets.set(m._id, m)
  }

  /** At startup: what the last refresh stored, so the engine has markets before the first refresh ends. */
  async load() {
    const tracked = this.d.tracked()
    const docs = await this.d.col.markets.find({ $or: [{ tradable: true }, { _id: { $in: tracked } }] }).toArray()
    this.markets = new Map(docs.map((m) => [m._id, m]))
    this.stats = { ...this.stats, tradable: docs.filter((m) => m.tradable).length, markets: docs.length }
    this.d.entityIndex?.setMarkets(docs.map(entityInput))
    return docs.length
  }

  /** Rebuilds the universe now; a refresh already running is shared. */
  refresh(): Promise<UniverseStats> {
    if (!this.running) this.running = this.rebuild().finally(() => (this.running = null))
    return this.running
  }

  get refreshing() {
    return this.running !== null
  }

  private async reference(now: number) {
    const { kalshi, log } = this.d
    if (now - this.seriesAt >= SERIES_EVERY_MS || !this.series.size) {
      try {
        const list = await kalshi.series()
        if (list.length) {
          this.series = new Map(list.map((s) => [s.ticker, { category: kalshiCategory(s.category ?? s.tags?.[0]), tags: s.tags ?? [], title: s.title }]))
          this.seriesAt = now
        }
      } catch (error) {
        log.warn("Kalshi series list failed; keeping the last one", { error: errorMessage(error) })
      }
    }
    if (now - this.eventsAt >= EVENTS_EVERY_MS || !this.events.size) {
      try {
        const events = new Map<string, EventInfo>()
        for await (const page of kalshi.openEventPages()) {
          for (const e of page) events.set(e.event_ticker, { title: e.title, category: e.category ? kalshiCategory(e.category) : null })
        }
        if (events.size) {
          this.events = events
          this.eventsAt = now
        }
      } catch (error) {
        log.warn("Kalshi events list failed; keeping the last one", { error: errorMessage(error) })
      }
    }
    if (this.d.alpacaSeries && (now - this.alpacaAt >= SERIES_EVERY_MS || !this.alpacaListed)) {
      try {
        const listed = await this.d.alpacaSeries()
        if (listed.length) {
          this.alpacaListed = new Set(listed)
          this.alpacaAt = now
        }
      } catch (error) {
        log.warn("Alpaca's series list failed; keeping the last one", { error: errorMessage(error) })
      }
    }
  }

  private async rebuild(): Promise<UniverseStats> {
    const { col, log, bus } = this.d
    const now = this.now()
    const s = this.d.settings()
    try {
      await this.reference(now.getTime())
      const tracked = new Set(this.d.tracked())
      const keep = new Map<string, MarketDoc>()
      // Markets that were tradable and now fail a filter: their documents say why.
      const dropped: AnyBulkWriteOperation<MarketDoc>[] = []
      let seen = 0
      for await (const page of this.d.kalshi.openMarketPages()) {
        for (const k of page) {
          if (!isPlainBinary(k)) continue
          seen += 1
          const doc = toMarketDoc(k, { series: this.series.get(k.event_ticker.split("-")[0]!), event: this.events.get(k.event_ticker) }, now)
          const reason = untradableReason(doc, s, this.alpacaListed, now)
          doc.tradable = reason === null
          doc.reason = reason
          if (doc.tradable || tracked.has(doc._id)) keep.set(doc._id, doc)
          else if (this.markets.get(doc._id)?.tradable) {
            const { yes_bid, yes_ask, yes_bid_size, yes_ask_size, last, previous, volume_24h, open_interest, status, quote_at, updated_at } = doc
            dropped.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { tradable: false, reason, yes_bid, yes_ask, yes_bid_size, yes_ask_size, last, previous, volume_24h, open_interest, status, quote_at, updated_at } } } })
          }
        }
      }
      // Tracked markets that left the open list (closed, settling) stay in memory as stored.
      const missing = [...tracked].filter((t) => !keep.has(t))
      if (missing.length) for (const m of await col.markets.find({ _id: { $in: missing } }).toArray()) keep.set(m._id, m)

      const docs = [...keep.values()]
      // The index first: it caches per ticker (a full rebuild is the slow part) and links each
      // event's markets, so a tennis or UFC market names both opponents.
      this.d.entityIndex?.setMarkets(docs.map(entityInput))
      for (const m of docs) {
        try {
          m.entities = this.d.entityIndex?.entitiesOfTicker?.(m._id) ?? this.d.entitiesOf(entityInput(m))
        } catch (error) {
          log.debug("entity parsing failed", { ticker: m._id, error: errorMessage(error) })
          m.entities = []
        }
      }
      try {
        this.d.models?.want(docs, this.d.held?.() ?? [])
      } catch (error) {
        log.warn("the models' want() failed", { error: errorMessage(error) })
      }
      let modeled = 0
      let withEdge = 0
      for (const m of docs) {
        if (m.updated_at.getTime() !== now.getTime()) continue
        Object.assign(m, priceMarket(this.d.models, m, now, log))
        if (m.fair) modeled += 1
        if (m.edge && m.edge.edge >= s.edge.core_min) withEdge += 1
      }

      const fresh = docs.filter((m) => m.updated_at.getTime() === now.getTime())
      for (let i = 0; i < fresh.length; i += WRITE_BATCH) {
        const ops: AnyBulkWriteOperation<MarketDoc>[] = fresh.slice(i, i + WRITE_BATCH).map(({ _id, ...rest }) => ({ updateOne: { filter: { _id }, update: { $set: rest }, upsert: true } }))
        await col.markets.bulkWrite(ops, { ordered: false })
      }
      for (let i = 0; i < dropped.length; i += WRITE_BATCH) await col.markets.bulkWrite(dropped.slice(i, i + WRITE_BATCH), { ordered: false })
      await col.markets.updateMany({ tradable: true, updated_at: { $lt: now } }, { $set: { tradable: false, reason: "no longer open on Kalshi" } })

      this.markets = keep
      const tradable = docs.filter((m) => m.tradable).length
      this.stats = { markets: seen, tradable, modeled, with_edge: withEdge, last_universe_at: now, last_error: null }
      bus.emit(
        "market.universe",
        { markets: seen, tradable, modeled, with_edge: withEdge },
        { summary: `Universe: ${tradable.toLocaleString("en-US")} tradable of ${seen.toLocaleString("en-US")} open markets; ${modeled} priced by a model, ${withEdge} with an edge`, level: "debug" },
      )
      return this.stats
    } catch (error) {
      this.stats = { ...this.stats, last_error: errorMessage(error) }
      throw error
    }
  }
}
