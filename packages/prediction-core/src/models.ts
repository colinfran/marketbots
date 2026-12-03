import type { EventOutcome } from "./alpaca"
import { buyPrice, FEE_PER_CONTRACT, outcomeProb, type Quote, sellPrice } from "./markets"

/**
 * The fair-value models' arithmetic (docs/plans/PREDICTION.md §3, §4.4), pure and tested. The
 * engine gathers the inputs (sportsbook lines, forecasts, spot prices) and calls these.
 */

/** The standard normal CDF (Abramowitz-Stegun 7.1.26 through erf; |error| < 1.5e-7). */
export const normalCdf = (x: number): number => {
  const sign = x < 0 ? -1 : 1
  const z = Math.abs(x) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * z)
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z)
  return 0.5 * (1 + sign * y)
}

export const clampP = (p: number, lo = 0.001, hi = 0.999) => Math.min(hi, Math.max(lo, p))

// ── Sports ──────────────────────────────────────────────────────────────────────────────────

/** American odds (-150, +130) as the implied probability, vig included. */
export const americanToProb = (odds: number): number | null => {
  if (!Number.isFinite(odds) || odds === 0 || (odds > -100 && odds < 100)) return null
  return odds < 0 ? -odds / (-odds + 100) : 100 / (odds + 100)
}

/** Decimal odds (1.67) as the implied probability, vig included. */
export const decimalToProb = (odds: number): number | null => (Number.isFinite(odds) && odds > 1 ? 1 / odds : null)

/**
 * Removes the bookmaker's margin from a set of implied probabilities of mutually exclusive outcomes
 * (proportional method): each divided by their sum. Two-way markets (a moneyline) or three-way
 * (soccer's home, draw, away).
 */
export const devig = (implied: number[]): number[] | null => {
  if (implied.length < 2 || implied.some((p) => !(p > 0 && p < 1))) return null
  const sum = implied.reduce((s, p) => s + p, 0)
  if (sum < 0.9 || sum > 1.25) return null
  return implied.map((p) => p / sum)
}

/** The standard deviation of the final margin (points) and of the total, per sport, from long-run game data. */
export const MARGIN_SD: Record<string, number> = { nfl: 13.5, ncaaf: 15.5, nba: 12, ncaab: 11, nhl: 2.3, mlb: 4.2, soccer: 1.8 }
export const TOTAL_SD: Record<string, number> = { nfl: 13.5, ncaaf: 16, nba: 18, ncaab: 15, nhl: 2.2, mlb: 4.3, soccer: 1.7 }

/**
 * P(team wins by more than `line`) when the book makes the team `bookSpread` (negative: favored by
 * that many). The expected margin is −bookSpread; margins are roughly normal with the sport's SD.
 * E.g. book KC −1.5 (expected margin +1.5), the market "KC wins by over 3.5": P(margin > 3.5).
 */
export const coverProb = (bookSpread: number, line: number, sd: number): number => clampP(1 - normalCdf((line - -bookSpread) / sd))

/** P(total points over `line`) when the book's total is `bookTotal`. */
export const overProb = (bookTotal: number, line: number, sd: number): number => clampP(1 - normalCdf((line - bookTotal) / sd))

/**
 * A team's win probability from the book's point spread alone (when there is no moneyline): the
 * normal approximation P(margin > 0).
 */
export const winProbFromSpread = (bookSpread: number, sd: number): number => clampP(1 - normalCdf(bookSpread / sd))

// ── Weather ─────────────────────────────────────────────────────────────────────────────────

/**
 * P(the day's value falls in [lo, hi]) from ensemble members (each a forecast of the day's high or
 * low): a Gaussian kernel around each member, recentred by `shift` (e.g. toward NWS's point
 * forecast) and widened by `kernelSd` (the station's recent forecast error). Brackets are inclusive
 * whole degrees as Kalshi writes them ("72° to 73°" is [71.5, 73.5)), so callers pass the edges
 * already widened by half a degree; null means open-ended.
 */
export const ensembleBracketProb = (members: number[], lo: number | null, hi: number | null, opts: { shift?: number; kernelSd?: number } = {}): number | null => {
  const xs = members.filter((m) => Number.isFinite(m))
  if (xs.length < 5) return null
  const shift = opts.shift ?? 0
  const sd = Math.max(0.3, opts.kernelSd ?? 1.5)
  let p = 0
  for (const m of xs) {
    const c = m + shift
    const upper = hi === null ? 1 : normalCdf((hi - c) / sd)
    const lower = lo === null ? 0 : normalCdf((lo - c) / sd)
    p += Math.max(0, upper - lower)
  }
  return clampP(p / xs.length)
}

export const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN)

export const stdev = (xs: number[]) => {
  if (xs.length < 2) return NaN
  const m = mean(xs)
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1))
}

// ── Price levels (crypto, indices, commodities) ─────────────────────────────────────────────

/**
 * P(price above `strike` at a time `years` away) for a driftless lognormal with annual volatility
 * `sigma`: N(d2) with d2 = (ln(S/K) − σ²T/2) / (σ√T). A strike at or below 0 is certain.
 */
export const aboveProb = (spot: number, strike: number, sigma: number, years: number): number => {
  if (!(spot > 0)) return 0.5
  if (!(strike > 0)) return clampP(1)
  if (!(years > 0) || !(sigma > 0)) return clampP(spot > strike ? 1 : spot < strike ? 0 : 0.5)
  const sd = sigma * Math.sqrt(years)
  return clampP(normalCdf((Math.log(spot / strike) - (sd * sd) / 2) / sd))
}

/** P(lo ≤ price ≤ hi) at expiry, from the same lognormal. */
export const rangeProb = (spot: number, lo: number, hi: number, sigma: number, years: number): number => clampP(aboveProb(spot, lo, sigma, years) - aboveProb(spot, hi, sigma, years))

/**
 * Annualized volatility from a series of closes taken every `secondsPerBar` seconds, around the
 * clock (crypto) or in session (indices: pass the session's seconds per year).
 */
export const realizedVol = (closes: number[], secondsPerBar: number, secondsPerYear = 365 * 86_400): number | null => {
  const rets: number[] = []
  for (let i = 1; i < closes.length; i++) {
    const a = closes[i - 1]!
    const b = closes[i]!
    if (a > 0 && b > 0) rets.push(Math.log(b / a))
  }
  if (rets.length < 10) return null
  const sd = stdev(rets)
  return Number.isFinite(sd) ? sd * Math.sqrt(secondsPerYear / secondsPerBar) : null
}

export const YEAR_SECONDS = 365 * 86_400

// ── Edge and sizing ─────────────────────────────────────────────────────────────────────────

export type Edge = { outcome: EventOutcome; price: number; edge: number }

/**
 * The edge of buying each side at the touch, after the fee: P(outcome) − price − fee. Returns the
 * better side, or null when neither side can be bought.
 */
export const bestEdge = (pYes: number, q: Pick<Quote, "yes_bid" | "yes_ask">, fee = FEE_PER_CONTRACT): Edge | null => {
  let best: Edge | null = null
  for (const outcome of ["yes", "no"] as const) {
    const price = buyPrice(q, outcome)
    if (price === null) continue
    const edge = outcomeProb(pYes, outcome) - price - fee
    if (!best || edge > best.edge) best = { outcome, price, edge }
  }
  return best
}

/** What holding `outcome` is worth over selling it now: P(outcome) − (bid − fee). Negative: sell. */
export const holdEdge = (pYes: number, outcome: EventOutcome, q: Pick<Quote, "yes_bid" | "yes_ask">, fee = FEE_PER_CONTRACT): number | null => {
  const price = sellPrice(q, outcome)
  return price === null ? null : outcomeProb(pYes, outcome) - (price - fee)
}

/**
 * The Kelly fraction of bankroll to stake on a contract bought at `price` (fee included) that pays
 * 1 with probability `p`: (p − c) / (1 − c). Zero without an edge.
 */
export const kellyFraction = (p: number, price: number, fee = FEE_PER_CONTRACT): number => {
  const c = price + fee
  if (!(c > 0 && c < 1) || !(p > c)) return 0
  return (p - c) / (1 - c)
}

/**
 * Contracts to buy: `kelly` × the Kelly fraction of equity (scaled by `scale`, the agent's
 * conviction), capped by every limit in dollars, then whole contracts.
 */
export const sizeContracts = (a: { p: number; price: number; equity: number; kelly: number; scale?: number; capsUsd: number[]; fee?: number }): { qty: number; stakeUsd: number; kellyPct: number } => {
  const fee = a.fee ?? FEE_PER_CONTRACT
  const f = kellyFraction(a.p, a.price, fee) * a.kelly * (a.scale ?? 1)
  const stake = Math.max(0, Math.min(f * a.equity, ...a.capsUsd))
  const qty = Math.floor(stake / (a.price + fee) + 1e-9)
  return { qty, stakeUsd: qty * (a.price + fee), kellyPct: f * 100 }
}

// ── Scoring ─────────────────────────────────────────────────────────────────────────────────

/** The Brier score of a probability for Yes against what happened (0 best, 1 worst). */
export const brier = (pYes: number, resolvedYes: boolean) => (pYes - (resolvedYes ? 1 : 0)) ** 2

/**
 * Skill against the market over resolved forecasts: 1 − Σ bot / Σ market. Above 0: the bot's
 * probabilities beat the prices it traded against; below: worse. Null with no forecasts.
 */
export const brierSkill = (rows: { bot: number; market: number }[]): number | null => {
  if (!rows.length) return null
  const bot = rows.reduce((s, r) => s + r.bot, 0)
  const market = rows.reduce((s, r) => s + r.market, 0)
  return market > 0 ? 1 - bot / market : null
}

// ── Calibration (§3.4: a prior and a check, not a trading model) ─────────────────────────────

/** Price buckets of ten cents, and horizons before the close, as the nightly study keeps them. */
export const CALIBRATION_HORIZONS_H = [1, 6, 24, 48] as const

export type CalibrationCell = { n: number; yes_rate: number; ev_buy_yes: number; ev_buy_no: number }

/** `cells[category][horizon][bucket]`, bucket = floor(price × 10). */
export type CalibrationTable = { built_at: string; markets: number; cells: Record<string, Record<string, (CalibrationCell | null)[]>> }

/** The cell for a market: its category (else "all"), the nearest horizon at or above its time to close. */
export const calibrationCell = (t: CalibrationTable | null, category: string, hoursToClose: number, price: number): CalibrationCell | null => {
  if (!t) return null
  const h = CALIBRATION_HORIZONS_H.find((x) => hoursToClose <= x) ?? 48
  const bucket = Math.min(9, Math.max(0, Math.floor(price * 10)))
  const pick = (c: string) => t.cells[c]?.[String(h)]?.[bucket] ?? null
  const own = pick(category)
  return own && own.n >= 50 ? own : pick("all")
}
