import "server-only"
import type { PortfolioHistory } from "@mb/prediction-core/alpaca"
import {
  type AccountSnapshot,
  type ChartBars,
  type DecisionDoc,
  type EngineStatusDoc,
  type HistoryRangeKey,
  MARKET_LIST_FIELDS,
  type MarketDoc,
  type OrderDoc,
  planId,
  type PositionPlanDoc,
  type SettlementDoc,
} from "@mb/prediction-core/db"
import { eventForViewer } from "@mb/prediction-core/events"
import { CATEGORIES, type Category, type ModelName } from "@mb/prediction-core/markets"
import type { CalibrationTable } from "@mb/prediction-core/models"
import { DEFAULT_SETTINGS, settingsSchema, type Settings, upgradePredictionSettings } from "@mb/prediction-core/settings"
import { signEngineRequest } from "@mb/prediction-core/stream-token"
import { addDays, marketDay, marketTime } from "@mb/prediction-core/time"
import { createEngineStatus, type EngineSummary as EngineSummaryOf } from "@mb/web-kit/engine-status"
import { createQueries, decisionLatency } from "@mb/web-kit/queries"
import { databaseStorage } from "@mb/web-kit/storage"
import type { Filter } from "mongodb"
import { connection } from "next/server"
import { getEpisodesBetween } from "./agent"
import { collections, mongoClient } from "./db"
import { env } from "./env"
import { closeBooks, type ClosedRow, type FillInput, type FillRow } from "./results"

/**
 * Read queries for the dashboard and JSON API. The engine's heartbeat comes from the engine itself;
 * everything else from MongoDB: the engine writes the books and the universe (`markets`) and copies
 * what the site shows from Alpaca and Kalshi (the account, equity history, chart points, the
 * calibration table) into the `cache` collection. Each query awaits `connection()`, so pages render
 * at request time. The queries every dashboard shares come from @mb/web-kit/queries; this bot's own
 * follow.
 */

// ─── Engine ──────────────────────────────────────────────────────────────────

export type EngineSummary = EngineSummaryOf<EngineStatusDoc>

/** The engine's heartbeat, from the engine itself (@mb/web-kit/engine-status). */
export const getEngine = createEngineStatus<EngineStatusDoc>({ streamUrl: env.engineStreamUrl, url: env.engineUrl, secret: env.streamTokenSecret, sign: signEngineRequest })

export const {
  getEngineState,
  getAudit,
  getCommands,
  getNotifications,
  getAiCallTimes,
  getTriggerTimes,
  getRecentEvents,
  getWireItems,
  getWireFacets,
  toTriggerViews,
  getWireTriggers,
  getWireActivity,
} = createQueries({
  collections,
  eventForViewer,
})

export const getSettingsDoc = async () => {
  await connection()
  return (await collections()).settings.findOne({ _id: "current" })
}

/** Current settings, or the defaults before the engine has ever started. */
export const getSettings = async (): Promise<Settings> => {
  const doc = await getSettingsDoc().catch(() => null)
  const parsed = settingsSchema.safeParse(upgradePredictionSettings(doc?.settings))
  return parsed.success ? parsed.data : DEFAULT_SETTINGS
}

/** Admin → System: the cluster's storage, every bot's database and the disk they are on (@mb/web-kit/storage). */
export const getDatabaseStorage = async () => {
  await connection()
  return databaseStorage(mongoClient())
}

// ─── Account ─────────────────────────────────────────────────────────────────

const readCache = async <T>(key: string): Promise<{ data: T; fetched_at: Date } | null> => {
  const doc = await (await collections()).cache.findOne({ _id: key })
  return doc ? { data: doc.data as T, fetched_at: doc.fetched_at } : null
}

const sum = <T>(rows: T[], value: (row: T) => number | null | undefined) => rows.reduce((s, r) => s + (value(r) ?? 0), 0)

/**
 * The account and its positions from the engine's snapshot (cache "alpaca:account", refreshed every
 * 15 seconds and after every fill), each position with its plan. Event contracts are cash only, so
 * equity is cash plus the positions' marks.
 */
export const getLiveAccount = async () => {
  await connection()
  const db = await collections()
  const [cached, plans, settings] = await Promise.all([readCache<AccountSnapshot>("alpaca:account"), db.plans.find().toArray(), getSettings()])
  if (!cached) return null
  const { account, held, as_of } = cached.data
  // The side Yes stands for ("74° to 75°", "Los Angeles R") and the event's title, from the universe.
  const symbols = (held ?? []).map((h) => h.symbol)
  const markets = symbols.length ? await db.markets.find({ _id: { $in: symbols } }, { projection: { yes_sub_title: 1, event_title: 1 } }).toArray() : []
  const marketById = new Map(markets.map((m) => [m._id, m]))
  const starting = settings.account.starting_capital
  const equity = Number(account.equity)
  const lastEquity = Number(account.last_equity) || equity
  const planById = new Map(plans.map((p) => [p._id, p]))
  const positions = (held ?? []).map((h) => ({
    ...h,
    sub: marketById.get(h.symbol)?.yes_sub_title ?? null,
    event_title: marketById.get(h.symbol)?.event_title ?? null,
    plan: planById.get(planId(h.symbol, h.outcome)) ?? null,
  }))
  return {
    equity,
    cash: Number(account.cash),
    dayPnl: equity - lastEquity,
    dayPnlPct: lastEquity ? ((equity - lastEquity) / lastEquity) * 100 : 0,
    totalPnl: equity - starting,
    totalPnlPct: ((equity - starting) / starting) * 100,
    startingCapital: starting,
    asOf: as_of,
    positions,
    cost: sum(positions, (p) => p.cost_usd),
    value: sum(positions, (p) => p.value_usd ?? p.cost_usd),
    unrealized: sum(positions, (p) => p.unrealized_usd),
    maxPayout: sum(positions, (p) => p.payout_usd),
  }
}

export type LiveAccount = NonNullable<Awaited<ReturnType<typeof getLiveAccount>>>
export type LivePosition = LiveAccount["positions"][number]

const HISTORY: { key: HistoryRangeKey; label: string }[] = [
  { key: "1D", label: "1D" },
  { key: "1W", label: "1W" },
  { key: "1M", label: "1M" },
  { key: "1A", label: "1Y" },
]

export type EquitySeries = { key: string; label: string; points: { t: number; equity: number }[] }

/** Equity over time from Alpaca's portfolio history (cache "alpaca:history:<range>"). */
export const getEquitySeries = async (): Promise<EquitySeries[]> => {
  await connection()
  return Promise.all(
    HISTORY.map(async (range) => {
      const history = (await readCache<PortfolioHistory>(`alpaca:history:${range.key}`))?.data
      const points = (history?.timestamp ?? [])
        .map((t, i) => ({ t: t * 1000, equity: history!.equity[i] }))
        .filter((p): p is { t: number; equity: number } => typeof p.equity === "number" && p.equity > 0)
      return { key: range.key, label: range.label, points }
    }),
  )
}

// ─── Markets ─────────────────────────────────────────────────────────────────

/** What a market is called on pages that only know its ticker: the question and the side Yes stands for. */
export type MarketInfo = { title: string; sub: string | null; category: Category | null }

/** Titles and categories for tickers: the universe first, then the bot's own records (a market leaves the universe a week after it settles). */
const marketInfo = async (symbols: string[]): Promise<Map<string, MarketInfo>> => {
  const unique = [...new Set(symbols)]
  const out = new Map<string, MarketInfo>()
  if (!unique.length) return out
  const db = await collections()
  const markets = await db.markets.find({ _id: { $in: unique } }, { projection: { title: 1, yes_sub_title: 1, category: 1 } }).toArray()
  for (const m of markets) out.set(m._id, { title: m.title, sub: m.yes_sub_title, category: m.category })
  const missing = unique.filter((s) => !out.has(s))
  if (missing.length) {
    const [settled, decided] = await Promise.all([
      db.settlements.find({ symbol: { $in: missing } }, { projection: { symbol: 1, title: 1, category: 1 } }).toArray(),
      db.decisions.find({ symbol: { $in: missing } }, { projection: { symbol: 1, title: 1, category: 1 } }).sort({ created_at: -1 }).toArray(),
    ])
    for (const d of [...settled, ...decided]) if (!out.has(d.symbol)) out.set(d.symbol, { title: d.title, sub: null, category: d.category })
  }
  return out
}

export type MarketRow = Pick<MarketDoc, keyof typeof MARKET_LIST_FIELDS>

export const MARKETS_PAGE_SIZE = 100

/** The universe, tradable markets first and then the busiest: one category, a search, a page of 100. */
export const getMarkets = async ({ category, q, page }: { category?: Category; q?: string; page: number }) => {
  await connection()
  const db = await collections()
  const filter: Filter<MarketDoc> = {}
  if (category) filter.category = category
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
    filter.$or = [{ _id: rx }, { title: rx }, { yes_sub_title: rx }, { event_title: rx }]
  }
  const [rows, total, counts, account, watches] = await Promise.all([
    db.markets
      .find(filter, { projection: MARKET_LIST_FIELDS })
      .sort({ tradable: -1, volume_24h: -1, _id: 1 })
      .skip(page * MARKETS_PAGE_SIZE)
      .limit(MARKETS_PAGE_SIZE)
      .toArray() as Promise<MarketRow[]>,
    db.markets.countDocuments(filter),
    db.markets.aggregate<{ _id: Category; total: number; tradable: number }>([{ $group: { _id: "$category", total: { $sum: 1 }, tradable: { $sum: { $cond: ["$tradable", 1, 0] } } } }]).toArray(),
    readCache<AccountSnapshot>("alpaca:account"),
    db.agentWatches.find({ status: "active", symbol: { $ne: null } }, { projection: { symbol: 1, note: 1 } }).toArray(),
  ])
  const held = new Map((account?.data.held ?? []).map((h) => [h.symbol, h]))
  const watched = new Map<string, string[]>()
  for (const w of watches) if (w.symbol) watched.set(w.symbol, [...(watched.get(w.symbol) ?? []), w.note])
  const byCategory = new Map(counts.map((c) => [c._id, c]))
  return {
    rows,
    total,
    categories: CATEGORIES.flatMap((c) => (byCategory.has(c) ? [byCategory.get(c)!] : [])),
    all: { total: counts.reduce((s, c) => s + c.total, 0), tradable: counts.reduce((s, c) => s + c.tradable, 0) },
    held,
    watched,
  }
}

// ─── Decisions, fills, settlements ───────────────────────────────────────────

/** A decision with the news items behind it, when news woke the agent (the "Triggered by" line). */
export type DecisionRow = DecisionDoc & { triggered_by?: { id: string; title: string; url: string | null }[] }

const withTriggers = async (decisions: DecisionDoc[]): Promise<DecisionRow[]> => {
  const ids = [...new Set(decisions.flatMap((d) => d.wire_item_ids ?? []))]
  if (!ids.length) return decisions
  const items = await (await collections()).wireItems.find({ _id: { $in: ids } }, { projection: { title: 1, url: 1 } }).toArray()
  const byId = new Map(items.map((i) => [i._id, { id: i._id, title: i.title, url: i.url }]))
  return decisions.map((d) => (d.wire_item_ids?.length ? { ...d, triggered_by: d.wire_item_ids.flatMap((id) => byId.get(id) ?? []) } : d))
}

export const listRecentDecisions = async (limit = 60): Promise<DecisionRow[]> => {
  await connection()
  return withTriggers(await (await collections()).decisions.find().sort({ created_at: -1 }).limit(limit).toArray())
}

export const listDailyStats = async () => {
  await connection()
  return (await collections()).dailyStats.find().sort({ trading_day: -1 }).toArray()
}

/**
 * Filled orders (or their filled part). Orders with the role "settlement" aren't trades: a
 * settlement is read from `settlements`.
 */
const FILLED: Filter<OrderDoc> = { filled_qty: { $gt: 0 }, role: { $ne: "settlement" } }

const toFill = (o: OrderDoc): FillInput => ({
  id: o._id,
  symbol: o.symbol,
  outcome: o.outcome,
  side: o.side,
  qty: o.filled_qty,
  price: o.filled_avg_price ?? o.limit_price ?? 0,
  at: o.filled_at ?? o.submitted_at ?? o.created_at,
  role: o.role,
  decider: o.decider,
  decision_id: o.decision_id,
})

/** A fill as the tables show it: the market's name, the P&L a sale realized, and the decision behind it. */
export type TradeRow = FillRow & MarketInfo & { rationale: string | null; agent_episode_id: string | null; probability: number | null }

/** A closed position with the market's name. */
export type ClosedTrade = ClosedRow & MarketInfo

/** Every fill and settlement, closed into positions (lib/results closeBooks), with the markets' names. */
const loadBooks = async (filter: { symbol?: string } = {}) => {
  const db = await collections()
  const [orders, settlements] = await Promise.all([
    db.orders.find({ ...FILLED, ...filter }).sort({ filled_at: 1 }).toArray(),
    db.settlements.find(filter).sort({ settled_at: -1 }).toArray(),
  ])
  const fills = orders.map(toFill)
  const decisionIds = [...new Set(fills.flatMap((f) => (f.decision_id ? [f.decision_id] : [])))]
  const [info, decisions] = await Promise.all([
    marketInfo([...fills.map((f) => f.symbol), ...settlements.map((s) => s.symbol)]),
    decisionIds.length
      ? db.decisions.find({ _id: { $in: decisionIds } }, { projection: { model: 1, rationale: 1, agent_episode_id: 1, probability: 1 } }).toArray()
      : Promise.resolve([] as DecisionDoc[]),
  ])
  const byDecision = new Map(decisions.map((d) => [d._id, d]))
  const books = closeBooks(fills, settlements, {
    category: (symbol) => info.get(symbol)?.category ?? null,
    model: (id) => (byDecision.get(id)?.model ?? null) as ModelName | null,
  })
  const named = (symbol: string): MarketInfo => info.get(symbol) ?? { title: symbol, sub: null, category: null }
  const trades: TradeRow[] = books.fills.map((f) => {
    const d = f.decision_id ? byDecision.get(f.decision_id) : undefined
    return { ...f, ...named(f.symbol), rationale: d?.rationale ?? null, agent_episode_id: d?.agent_episode_id ?? null, probability: d?.probability ?? null }
  })
  const closed: ClosedTrade[] = books.closed.map((c) => {
    const s = c.how === "settlement" ? settlements.find((x) => x._id === c.id) : undefined
    return { ...c, ...named(c.symbol), ...(s ? { title: s.title } : {}), category: c.category ?? named(c.symbol).category }
  })
  return { trades: trades.reverse(), closed, settlements }
}

/** Every fill (newest first) and every closed position. */
export const getBooks = async () => {
  await connection()
  return loadBooks()
}

/** The public JSON API's fills, newest first. */
export const listTrades = async (limit = 300) => (await getBooks()).trades.slice(0, limit)

export const getDay = async (day: string) => {
  await connection()
  const db = await collections()
  // The New York day, midnight to midnight.
  const from = marketTime(day, "00:00")
  const to = marketTime(addDays(day, 1), "00:00")
  const [stats, episodes, decisions, books] = await Promise.all([
    db.dailyStats.findOne({ _id: day }),
    getEpisodesBetween(from, to),
    db.decisions.find({ trading_day: day }).sort({ created_at: 1 }).toArray(),
    loadBooks(),
  ])
  return {
    stats,
    episodes,
    decisions: await withTriggers(decisions),
    trades: books.trades.filter((t) => marketDay(t.at) === day),
    closed: books.closed.filter((c) => marketDay(c.closed_at) === day),
  }
}

/** Days with any activity, newest first, merged with their stats. */
export const listDays = async () => {
  await connection()
  const db = await collections()
  const [stats, days, settled] = await Promise.all([listDailyStats(), db.decisions.distinct("trading_day"), db.settlements.distinct("trading_day")])
  const byDay = new Map(stats.map((s) => [s.trading_day, s]))
  const all = [...new Set([...days, ...settled, ...stats.map((s) => s.trading_day)])].sort().reverse()
  const counts = await db.decisions
    .aggregate<{ _id: string; total: number; executed: number }>([{ $group: { _id: "$trading_day", total: { $sum: 1 }, executed: { $sum: { $cond: [{ $eq: ["$status", "executed"] }, 1, 0] } } } }])
    .toArray()
  const countByDay = new Map(counts.map((c) => [c._id, c]))
  return all.map((day) => ({ day, stats: byDay.get(day) ?? null, decisions: countByDay.get(day) ?? { total: 0, executed: 0 } }))
}

// ─── One market ──────────────────────────────────────────────────────────────

/** A point on the market's chart, with the bot's fills drawn at the Yes price they correspond to. */
export type ChartFill = { side: "buy" | "sell"; outcome: "yes" | "no"; qty: number; price: number; realized_pnl: number | null; t: number }
export type PriceRow = { t: number; p: number; fills: ChartFill[] }
export type PriceRange = { key: string; label: string; intraday: boolean; rows: PriceRow[] }

/** Attaches each fill to the point whose window holds it (a point's time ≤ the fill's < the next point's). */
export const toRows = (points: { t: number; p: number }[], fills: ChartFill[]): PriceRow[] => {
  const rows: PriceRow[] = points.map((pt) => ({ t: pt.t, p: pt.p, fills: [] }))
  for (const fill of fills) {
    const idx = rows.findLastIndex((r) => r.t <= fill.t)
    if (idx < 0 || (idx === rows.length - 1 && fill.t - rows[idx].t > 86_400_000)) continue
    rows[idx].fills.push(fill)
  }
  return rows
}

/** Everything the market's page shows: the universe document, the chart, the bot's position, plans, forecasts, decisions, orders and results. */
export const getMarketPage = async (ticker: string) => {
  await connection()
  const db = await collections()
  const [market, chart, account, plans, forecasts, decisions, orders, books] = await Promise.all([
    db.markets.findOne({ _id: ticker }),
    readCache<ChartBars>(`chart:${ticker}`),
    readCache<AccountSnapshot>("alpaca:account"),
    db.plans.find({ symbol: ticker }).toArray(),
    db.forecasts.find({ symbol: ticker }).sort({ created_at: -1 }).limit(100).toArray(),
    db.decisions.find({ symbol: ticker }).sort({ created_at: -1 }).limit(200).toArray().then(withTriggers),
    db.orders.find({ symbol: ticker }).sort({ created_at: -1 }).limit(200).toArray(),
    loadBooks({ symbol: ticker }),
  ])
  const siblings = market
    ? await db.markets
        .find({ event_ticker: market.event_ticker, _id: { $ne: ticker } }, { projection: MARKET_LIST_FIELDS })
        .sort({ _id: 1 })
        .limit(40)
        .toArray()
    : []
  const held = account?.data.held.filter((h) => h.symbol === ticker) ?? []
  // A No contract at 54¢ is the Yes price at 46¢: the chart is the Yes price, so No fills draw at 1 − their price.
  const chartFills: ChartFill[] = books.trades.map((t) => ({ side: t.side, outcome: t.outcome, qty: t.qty, price: t.price, realized_pnl: t.realized_pnl, t: t.at.getTime() }))
  const ranges = chart?.data.ranges
  const charts: PriceRange[] = [
    { key: "1D", label: "1D", intraday: true, rows: toRows(ranges?.["1D"] ?? [], chartFills) },
    { key: "1W", label: "1W", intraday: true, rows: toRows(ranges?.["1W"] ?? [], chartFills) },
    { key: "ALL", label: "All", intraday: true, rows: toRows(ranges?.ALL ?? [], chartFills) },
  ]
  return { market, held, plans: plans as PositionPlanDoc[], forecasts, decisions, orders, trades: books.trades, closed: books.closed, settlements: books.settlements as SettlementDoc[], charts, siblings: siblings as MarketRow[] }
}

// ─── Analytics ───────────────────────────────────────────────────────────────

/** The forecast ledger's resolved forecasts (the newest 5,000) and the nightly calibration table, if the engine has built one. */
export const getLedger = async () => {
  await connection()
  const db = await collections()
  const [forecasts, table] = await Promise.all([
    db.forecasts
      .find({ result: { $in: ["yes", "no"] } }, { projection: { source: 1, p_yes: 1, market_p_yes: 1, result: 1, brier: 1, market_brier: 1, resolved_at: 1, category: 1 } })
      .sort({ resolved_at: -1 })
      .limit(5000)
      .toArray(),
    readCache<CalibrationTable>("calibration"),
  ])
  return { forecasts, table: table?.data ?? null }
}

/** News-engine analytics: how much of what the feeds see wakes the agent, and how fast it decides. */
export const getWireAnalytics = async () => {
  await connection()
  const db = await collections()
  const week = new Date(Date.now() - 7 * 86_400_000)
  const month = new Date(Date.now() - 30 * 86_400_000)
  const [decisions, activity, filledIds] = await Promise.all([
    db.decisions.find({ created_at: { $gte: month }, "wire_item_ids.0": { $exists: true } }, { projection: { status: 1, checks: 1, created_at: 1, wire_item_ids: 1 } }).toArray(),
    getWireActivity(),
    db.orders.distinct("decision_id", { ...FILLED, created_at: { $gte: week } }),
  ])
  const ids = [...new Set(decisions.flatMap((d) => d.wire_item_ids ?? []))]
  const items = ids.length ? await db.wireItems.find({ _id: { $in: ids } }, { projection: { first_seen_at: 1 } }).toArray() : []
  const seen = new Map(items.map((i) => [i._id, i.first_seen_at]))
  const filled = new Set(filledIds)
  const weekDecisions = decisions.filter((d) => d.created_at >= week)
  return {
    funnel: {
      items: activity.items,
      triggers: activity.triggers,
      decisions: weekDecisions.length,
      approved: weekDecisions.filter((d) => d.status !== "noop" && d.status !== "rejected" && d.checks?.length && d.checks.every((c) => c.ok)).length,
      filled: weekDecisions.filter((d) => filled.has(d._id)).length,
    },
    ...decisionLatency(decisions, (id) => seen.get(id)),
  }
}

/** The JSON API's status: the account, the engine's state and the agent's. */
export const getStatus = async () => {
  const [account, engine] = await Promise.all([getLiveAccount(), getEngine()])
  const s = engine.status
  const agent = s?.agent
  return {
    account,
    engine: s
      ? { online: engine.online, status: s.status, kill_switch: s.kill_switch, broker: { configured: s.broker.configured, rest: s.broker.rest }, kalshi: { state: s.kalshi.state, markets: s.kalshi.markets, tradable: s.kalshi.tradable } }
      : { online: false },
    agent: agent
      ? { level: agent.level, state: agent.state, model: agent.model, episodes_today: agent.episodes_today, last_episode_at: agent.last_episode_at, entries_paused: agent.entries_paused }
      : null,
  }
}

