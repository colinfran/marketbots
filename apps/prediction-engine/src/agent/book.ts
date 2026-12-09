import { checkEntry, type EnvelopeHistory } from "@mb/agent/envelope"
import type { AgentAccount } from "@mb/agent/runtime"
import { breakerLiftsAt } from "@mb/core/db"
import type { HeldPosition, PositionPlanDoc } from "@mb/prediction-core/db"
import { buyPrice, CATEGORY_LABEL, type MarketDoc, MODEL_LABEL, type Quote, round2, sellPrice, spreadOf, yesMid } from "@mb/prediction-core/markets"
import { formatDateTime } from "@mb/prediction-core/time"
import { pendingPayouts } from "../bot/risk"
import type { AgentHost } from "../engine"

/**
 * What the prediction agent works with (the engine's AgentHost), and its view of the paper account:
 * the book it holds, the limits code enforces, its envelope's history and the account for the
 * breakers (docs/plans/PREDICTION.md §4.5).
 */

export type PredictionAgentDeps = AgentHost

const HOUR = 3_600_000

/** Cents for a price under $1 ("46¢"), dollars otherwise. */
export const cents = (p: number | null | undefined) => (p === null || p === undefined || !Number.isFinite(p) ? "n/a" : `${Math.round(p * 100)}¢`)
export const pct = (p: number | null | undefined) => (p === null || p === undefined || !Number.isFinite(p) ? "n/a" : `${Math.round(p * 1000) / 10}%`)
export const usd = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? "n/a" : `$${round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)

/** "in 3 h", "in 2 d", "closed". */
export const untilText = (at: Date | string | number | null | undefined, now = Date.now()) => {
  if (!at) return "n/a"
  const ms = new Date(at).getTime() - now
  if (ms <= 0) return "closed"
  if (ms < HOUR) return `in ${Math.max(1, Math.round(ms / 60_000))} min`
  if (ms < 48 * HOUR) return `in ${Math.round(ms / HOUR)} h`
  return `in ${Math.round(ms / (24 * HOUR))} d`
}

/** A market's latest quote: the watch set's, else the universe document's. */
export const quoteOf = (d: Pick<AgentHost, "quotes" | "universe">, ticker: string): Quote | null => {
  const q = d.quotes.quote(ticker, 5 * 60_000)
  if (q) return q
  const m = d.universe.get(ticker)
  return m ? { yes_bid: m.yes_bid, yes_ask: m.yes_ask, yes_bid_size: m.yes_bid_size, yes_ask_size: m.yes_ask_size, last: m.last, at: m.quote_at ?? m.updated_at } : null
}

/** The Yes price a watch compares against: the midpoint. */
export const yesPrice = (d: Pick<AgentHost, "quotes" | "universe">, ticker: string) => {
  const q = quoteOf(d, ticker)
  return q ? yesMid(q) : null
}

/** One market on one line: title, sub-title, both sides' prices, volume, close, the model's view. */
export const marketLine = (m: MarketDoc, q: Pick<Quote, "yes_bid" | "yes_ask" | "last"> | null, now = Date.now()) => {
  const quote = q ?? m
  const fair = m.fair ? ` · ${MODEL_LABEL[m.fair.model]} ${pct(m.fair.p_yes)} Yes (confidence ${Math.round(m.fair.confidence * 100)}%)` : ""
  const edge = m.edge && m.edge.edge > 0 ? ` · best edge: buy ${m.edge.outcome} at ${cents(m.edge.price)}, ${cents(m.edge.edge)} after fees` : ""
  return `${m._id}: ${m.title}${m.yes_sub_title ? ` — Yes = ${m.yes_sub_title}` : ""} · Yes ${cents(quote.yes_bid)}/${cents(quote.yes_ask)} (No ${cents(buyPrice(quote, "no"))} to buy) · vol 24h ${Math.round(m.volume_24h)} · closes ${untilText(m.close_time, now)}${fair}${edge}`
}

/** The plans of held positions, by `ticker:outcome`. */
export const plansOf = async (d: Pick<AgentHost, "ctx">): Promise<Map<string, PositionPlanDoc>> => {
  const plans = await d.ctx.col.plans.find({}).toArray()
  return new Map(plans.map((p) => [p._id, p]))
}

/** A side's probability (as stored) as the probability of Yes. */
export const pYesOf = (outcome: "yes" | "no", p: number | null | undefined) => (p === null || p === undefined ? null : outcome === "yes" ? p : Math.round((1 - p) * 10_000) / 10_000)

/** A side's probability (as stored) as both, each named by its side: "Yes 34% / No 66%". */
export const bothSides = (outcome: "yes" | "no", p: number | null | undefined) => {
  const y = pYesOf(outcome, p)
  return y === null ? "n/a" : `Yes ${pct(y)} / No ${pct(Math.round((1 - y) * 10_000) / 10_000)}`
}

const heldLine = (d: PredictionAgentDeps, h: HeldPosition, plan: PositionPlanDoc | undefined, now: number) => {
  const q = quoteOf(d, h.symbol)
  const book = h.book === "core" ? `EDGE CORE (${plan?.model ? MODEL_LABEL[plan.model] : "model"})` : h.book === "agent" ? "yours" : "unplanned"
  const market = d.universe.get(h.symbol)
  const fair = market?.fair ? `; model now ${pct(market.fair.p_yes)} Yes` : ""
  return [
    `- ${h.symbol} ${h.outcome.toUpperCase()} × ${h.qty} [${book}]: ${h.title}${market?.yes_sub_title ? ` (Yes = ${market.yes_sub_title})` : ""}`,
    `  paid ${cents(h.avg_price)}, bid now ${cents(q ? sellPrice(q, h.outcome) : h.mark)}, unrealized ${usd(h.unrealized_usd)}, pays ${usd(h.payout_usd)} if right; closes ${untilText(h.close_time, now)}`,
    `  probabilities at entry ${bothSides(h.outcome, plan?.entry_probability)}, last ${bothSides(h.outcome, h.probability)}${fair}; held until it settles${h.thesis ? `; thesis: ${h.thesis.slice(0, 200)}` : ""}`,
  ].join("\n")
}

/** YOUR BOOK: the account, each position with its plan (each waits for its settlement), and the limits code enforces now. */
export const bookText = async (d: PredictionAgentDeps, now = new Date()): Promise<string> => {
  const snap = d.snapshot()
  const held = d.held()
  const plans = await plansOf(d)
  const s = d.ctx.settings.current
  const lines: string[] = ["YOUR BOOK"]
  if (!d.ctx.alpaca) lines.push("- No broker: the bot's Alpaca keys aren't set, so nothing can be bought. Set watches and notes only.")
  if (snap) {
    const equity = Number(snap.account.equity)
    const start = s.account.starting_capital
    lines.push(`- Equity ${usd(equity)} (started at ${usd(start)}, ${pct((equity - start) / start)} total), cash ${usd(Number(snap.account.cash))}. Event contracts are cash only.`)
  }
  if (!held.length) lines.push("- No positions.")
  else if (s.exit.cut_losses) {
    lines.push(
      `- Every position is held until its market settles, unless its market all but rules it out: once its side is bid at ${cents(s.exit.max_bid)} or less and at ${pct(s.exit.max_share_of_cost)} of its cost or less for ${s.exit.confirm_minutes} min, the engine sells it for what's left and never buys that market again. A market held takes no new buy.`,
    )
  } else lines.push("- Every position is held until its market settles: nothing is sold, and a market held takes no new buy.")
  for (const h of held) lines.push(heldLine(d, h, plans.get(`${h.symbol}:${h.outcome}`), now.getTime()))
  lines.push(...(await limitsText(d, now)))
  return lines.join("\n")
}

/** The envelope's history: the agent's entries and exits from the decisions collection. */
export const envelopeHistory = async (d: Pick<PredictionAgentDeps, "ctx" | "held">, now = Date.now()): Promise<EnvelopeHistory> => {
  const since = new Date(now - 72 * HOUR)
  const decisions = await d.ctx.col.decisions
    .find({ decider: "agent", status: "executed", created_at: { $gte: since }, action: { $in: ["buy", "sell"] } }, { projection: { symbol: 1, action: 1, created_at: 1, reason: 1, rationale: 1 } })
    .sort({ created_at: 1 })
    .toArray()
  const entries: { symbol: string; at: number }[] = []
  const lastAction = new Map<string, number>()
  const lastExit = new Map<string, number>()
  const lastStopOut = new Map<string, number>()
  for (const x of decisions) {
    const at = x.created_at.getTime()
    lastAction.set(x.symbol, at)
    if (x.action === "buy") {
      if (now - at < 24 * HOUR) entries.push({ symbol: x.symbol, at })
    } else {
      lastExit.set(x.symbol, at)
      if (/stop/i.test(`${x.reason ?? ""} ${x.rationale ?? ""}`)) lastStopOut.set(x.symbol, at)
    }
  }
  return { openPositions: d.held().filter((h) => h.book === "agent").length, entries, lastAction, lastExit, lastStopOut }
}

/** LIMITS: what code enforces right now, from the risk state (one Alpaca read) and the envelope. */
export const limitsText = async (d: PredictionAgentDeps, now = new Date()): Promise<string[]> => {
  const s = d.ctx.settings.current
  const r = s.risk
  const env = s.agent.envelope
  const lines = ["LIMITS (enforced by code)"]
  let blocked: string | null = null
  if (d.ctx.alpaca) {
    try {
      const { risk } = await d.exec.riskState(now)
      lines.push(
        `- Day P&L ${usd(risk.day_pnl)} (${pct(risk.day_pnl_pct / 100)}); new entries ${risk.new_entries_allowed ? "allowed" : `blocked (${risk.notes.join("; ") || "risk limits"})`}; ${usd(risk.deployable_cash)} deployable cash; ${risk.open_positions}/${risk.max_open_positions} positions; ${risk.orders_left} orders left today.`,
      )
      if (!risk.new_entries_allowed) blocked = "risk limits"
    } catch {
      lines.push("- The account couldn't be read just now; code checks it again at every order.")
    }
  }
  const closed = await d.exec.alpacaClosed(now)
  if (closed) {
    blocked = closed
    lines.push(`- Nothing can be bought right now: ${closed}. Decide anyway when it matters (watches and notes for the open; a buy now is refused), and use the time to research.`)
  }
  const paused = d.pause.get()
  if (paused) {
    blocked = paused.reason
    lines.push(`- Your new entries are paused by a breaker: ${paused.reason}. Until ${formatDateTime(breakerLiftsAt(paused.at))}, when the pause lifts by itself (or the owner resumes them sooner), every buy is refused.`)
  }
  const h = await envelopeHistory(d, now.getTime())
  const e = checkEntry("", h, env, now.getTime())
  lines.push(
    `- Your envelope: ${h.entries.length}/${env.entries_per_day} entries in 24 h, ${h.entries.filter((x) => now.getTime() - x.at < HOUR).length}/${env.entries_per_hour} in the last hour, ${h.openPositions}/${env.max_open_positions} open; ${e.approved || blocked ? "" : `entries refused now: ${e.reason}; `}one action per market per ${env.symbol_action_minutes} min.`,
    `- Sizing is code's: ${r.kelly_fraction} × the Kelly stake from the probability of the side (p_yes for Yes, p_no for No) and its price, scaled 0.75× at conviction 1 up to 1.25× at 10, at most ${r.max_position_pct}% of equity per market, ${r.max_event_pct}% per event, ${r.max_category_pct}% per category, and ${r.max_book_take_pct}% of the contracts Kalshi's book shows at the price.`,
    `- A buy of Yes needs p_yes, a buy of No needs p_no, to beat that side's price by ${cents(s.edge.agent_min)} after the $0.02 fee; p_yes and p_no must add to 1, and a buy whose probabilities make the other side the cheap one is refused (the sides look swapped); a price from ${cents(r.min_price)} to ${cents(r.max_price)}; a spread of at most ${cents(r.max_spread)}; ${r.min_minutes_to_close} min to ${r.max_days_to_close} days to the close; ${s.models.sports.in_play_entries ? "" : "no new bets on a game already under way; "}one side per market.`,
  )
  return lines
}

/** The account and today's P&L %, for the heartbeat and the breakers. */
export const agentAccount = async (d: PredictionAgentDeps): Promise<AgentAccount | null> => {
  const snap = d.snapshot()
  if (!snap) return null
  const held = d.held()
  // A settled winner leaves Alpaca's positions at once but is paid up to 24 h later: counted, so the
  // drawdown breaker doesn't read a payout in transit as a loss.
  const pending = await pendingPayouts(d.ctx.col, new Set(snap.positions.map((p) => p.symbol)))
  const equity = Number(snap.account.equity) + pending
  const last = Number(snap.account.last_equity) || equity
  const start = d.ctx.settings.current.account.starting_capital
  const closed = await d.ctx.col.settlements.countDocuments({})
  return {
    account: {
      starting_usd: start,
      cash_usd: Number(snap.account.cash),
      equity_usd: equity,
      exposure_usd: round2(held.reduce((s, h) => s + h.cost_usd, 0)),
      realized_pnl_usd: 0,
      unrealized_pnl_usd: round2(held.reduce((s, h) => s + (h.unrealized_usd ?? 0), 0)),
      return_pct: start > 0 ? round2(((equity - start) / start) * 100) : 0,
      open_positions: held.length,
      closed_positions: closed,
    },
    dayPnlPct: last > 0 ? round2(((equity - last) / last) * 100) : 0,
  }
}

/** A market's full description for the brief and the market tool. */
export const marketDetail = async (d: PredictionAgentDeps, m: MarketDoc, now = new Date()): Promise<string> => {
  const q = quoteOf(d, m._id)
  const quote = q ?? m
  const lines = [
    `${m._id} (${CATEGORY_LABEL[m.category]}) — ${m.event_title ? `${m.event_title}: ` : ""}${m.title}`,
    // Never Kalshi's No sub-title: it repeats the Yes one (6,743 of 6,769 markets, 2026-12-03), so it read as "No = the same as Yes".
    `Yes = ${m.yes_sub_title ?? "the title's question resolves Yes"}; No = anything else (No wins exactly when Yes doesn't)`,
    `Prices: Yes bid ${cents(quote.yes_bid)} / ask ${cents(quote.yes_ask)} (spread ${cents(spreadOf(quote))}); buying No costs ${cents(buyPrice(quote, "no"))}; last ${cents(m.last)}, yesterday ${cents(m.previous)}; volume 24 h ${Math.round(m.volume_24h)}, open interest ${Math.round(m.open_interest)}.`,
    `Closes ${formatDateTime(m.close_time)} (${untilText(m.close_time, now.getTime())})${m.occurs_at ? `; the outcome is expected ${formatDateTime(m.occurs_at)}` : ""}; status ${m.status}${m.can_close_early ? ", can close early" : ""}.${m.tradable ? "" : ` Not tradable by the bot: ${m.reason ?? "outside its filters"}.`}`,
  ]
  if (m.fair) {
    const inputs = Object.entries(m.fair.inputs)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ")
    lines.push(`Model (${MODEL_LABEL[m.fair.model]}): ${pct(m.fair.p_yes)} Yes, confidence ${Math.round(m.fair.confidence * 100)}%${inputs ? ` (${inputs})` : ""}.`)
  } else lines.push("Model: none covers this market; the price is all code knows.")
  if (m.rules) lines.push(`Rules: ${m.rules.slice(0, 700)}`)
  return lines.join("\n")
}
