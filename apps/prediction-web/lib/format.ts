/**
 * Display formatting, shared by server and client components. Times show in the owner's time zone
 * (NEXT_PUBLIC_DISPLAY_TIMEZONE, Pacific), like the other dashboards'. A market's close also gives
 * New York time, the time Kalshi's daily markets settle on, in parentheses: "5:00 PM (8:00 PM ET)".
 * Days are New York dates (@mb/prediction-core/time marketDay).
 *
 * The bot's units: contracts are whole numbers; a contract's price is dollars from $0.01 to $0.99,
 * shown in cents ("46¢"); a probability is a percentage ("58%"); P&L and costs are dollars.
 */

import { MARKET_TZ } from "@mb/prediction-core/time"
import { zonedFormat } from "@mb/ui/lib/format"

export { ago, duration, num, pct, titleCase, tone, until, usd } from "@mb/ui/lib/format"

const missing = (value: number | null | undefined): value is null | undefined => value === null || value === undefined || !Number.isFinite(value)

/** Whole cents as "46", fractions of a cent (Kalshi quotes tenths on some markets) as "46.5". */
const centsText = (value: number) => {
  const c = Math.round(Math.abs(value) * 1000) / 10
  return Number.isInteger(c) ? String(c) : c.toFixed(1)
}

/** A contract's price: "46¢" under a dollar, "$1.00" at or above it (a settled winner's payout). */
export const price = (value: number | null | undefined) => {
  if (missing(value)) return "—"
  if (Math.abs(value) >= 1) return `$${value.toFixed(2)}`
  return `${value < 0 ? "−" : ""}${centsText(value)}¢`
}

/** An edge or a price difference in cents, always signed: "+6¢", "−2.5¢". */
export const edge = (value: number | null | undefined) => {
  if (missing(value)) return "—"
  const text = centsText(value)
  if (text === "0") return "0¢"
  return `${value > 0 ? "+" : "−"}${text}¢`
}

/** A probability (0–1) as a percentage: "58%"; one decimal near the ends ("0.4%", "99.6%"). */
export const prob = (value: number | null | undefined) => {
  if (missing(value)) return "—"
  const p = value * 100
  const rounded = Math.round(p)
  if ((p < 1 || p > 99) && Math.abs(p - rounded) >= 0.05) return `${p.toFixed(1)}%`
  return `${rounded}%`
}

/** A move in probability points (the Yes price's change × 100): "+3 pts", "−0.5 pts". */
export const points = (value: number | null | undefined) => {
  if (missing(value)) return "—"
  const p = Math.round(value * 1000) / 10
  if (p === 0) return "0 pts"
  const abs = Math.abs(p)
  return `${p > 0 ? "+" : "−"}${Number.isInteger(abs) ? abs : abs.toFixed(1)} pts`
}

/** Whole contracts: "1,200". */
export const contracts = (value: number | null | undefined) => (missing(value) ? "—" : Math.round(value).toLocaleString("en-US"))

const compactFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 })

/** Contracts traded or open, compact: "950", "25.2K", "1.4M". */
export const compact = (value: number | null | undefined) => (missing(value) ? "—" : compactFormat.format(value))

/** A Brier score (0 best, 1 worst), three decimals. */
export const brierScore = (value: number | null | undefined) => (missing(value) ? "—" : value.toFixed(3))

/** "Yes" / "No". */
export const outcomeLabel = (outcome: string | null | undefined) => (outcome === "yes" ? "Yes" : outcome === "no" ? "No" : "—")

/** Who published a news-engine item: its domain, else the source's id. */
export const wireSource = (source: string, domain?: string | null) => domain ?? source

export const TIME_ZONE = process.env.NEXT_PUBLIC_DISPLAY_TIMEZONE || "America/Los_Angeles"

/** "10:30:15 AM" (live feeds) and "Oct 26, 10:30 AM", in the owner's time zone. */
export const { time, dateTime } = zonedFormat(TIME_ZONE)

type When = Date | string | number

const clockFormat = (timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" })
const localClock = clockFormat(TIME_ZONE)
const nyClock = clockFormat(MARKET_TZ)
const localDayClock = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })

/** "9:16 PM" in the owner's time zone. */
export const clock = (value: When) => localClock.format(new Date(value))

/** "Nov 20, 6:30 AM" in the owner's time zone. */
export const dayClock = (value: When) => localDayClock.format(new Date(value))

/** A market's close: "Dec 3, 5:00 PM (8:00 PM ET)". */
export const closeTime = (value: When | null | undefined) => (value ? `${dayClock(value)} (${nyClock.format(new Date(value))} ET)` : "—")

/** Time left before a close: "in 3d 4h", "in 2h 10m", "in 12m", "closed". */
export const timeLeft = (value: When | null | undefined, now = Date.now()) => {
  if (!value) return "—"
  const m = Math.floor((new Date(value).getTime() - now) / 60_000)
  if (m <= 0) return "closed"
  if (m < 60) return `in ${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `in ${h}h${m % 60 ? ` ${m % 60}m` : ""}`
  const d = Math.floor(h / 24)
  return `in ${d}d${h % 24 ? ` ${h % 24}h` : ""}`
}

/** Where a decision's reasoning lives: the agent's episode (the core's decisions keep their own rationale and model inputs). */
export const decisionHref = (d: { agent_episode_id?: string | null }) => (d.agent_episode_id ? `/agent/${d.agent_episode_id}` : null)

/** A market's page. */
export const marketHref = (ticker: string) => `/markets/${encodeURIComponent(ticker)}`
