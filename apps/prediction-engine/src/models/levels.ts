import type { FairValue, MarketDoc } from "@mb/prediction-core/markets"
import { aboveProb, clampP, rangeProb, stdev, YEAR_SECONDS } from "@mb/prediction-core/models"
import type { Settings } from "@mb/prediction-core/settings"
import { formatDateTime, marketClock, marketDay } from "@mb/prediction-core/time"
import type { KrakenFeed } from "../feeds/kraken"
import type { Chart, YahooFeed } from "../feeds/yahoo"

/**
 * The volatility model (docs/plans/PREDICTION.md §3.3) for Kalshi's price-level markets: "Bitcoin
 * at or above $X at 5 pm ET", the ranges, the 15-minute up/down markets, the S&P 500 and Nasdaq-100
 * at the hour and at the close, and natural gas at 5 pm. Each is a digital option: the
 * probability of a driftless lognormal finishing beyond the strike (or inside the range) at the
 * market's close, from the spot and the realized volatility of 5-minute returns (floored by
 * settings).
 *
 * Sources: Kraken's spot for the coins (Kalshi settles on CF Benchmarks' real-time indices, which
 * track the big USD venues within a few dollars); Yahoo's ^GSPC and ^NDX, which matched Kalshi's
 * settlement to the cent (KXINXU-26DEC02H1000 settled at 7413.11, Yahoo's 10:00 print), priced only
 * during the regular session for same-session settlements; Yahoo's front-month NG=F for natural gas.
 * Left out on purpose: gold and silver (they settle on a spot price, and Yahoo only has the futures,
 * about 0.7% above spot, wider than the strike spacing), WTI (its rules name a different date and
 * strike than its title), and the monthly highs and lows (barrier questions, not a close).
 */

export type AssetClass = "crypto" | "index" | "futures"
export type Asset = { code: string; name: string; cls: AssetClass; source: "kraken" | "yahoo"; symbol: string; base: number; rules: RegExp }

export const ASSETS: Record<string, Asset> = {
  BTC: { code: "BTC", name: "Bitcoin", cls: "crypto", source: "kraken", symbol: "BTC", base: 0.75, rules: /CF Benchmarks/i },
  ETH: { code: "ETH", name: "Ethereum", cls: "crypto", source: "kraken", symbol: "ETH", base: 0.75, rules: /CF Benchmarks/i },
  SOL: { code: "SOL", name: "Solana", cls: "crypto", source: "kraken", symbol: "SOL", base: 0.7, rules: /CF Benchmarks/i },
  XRP: { code: "XRP", name: "XRP", cls: "crypto", source: "kraken", symbol: "XRP", base: 0.7, rules: /CF Benchmarks/i },
  DOGE: { code: "DOGE", name: "Dogecoin", cls: "crypto", source: "kraken", symbol: "DOGE", base: 0.7, rules: /CF Benchmarks/i },
  SPX: { code: "SPX", name: "S&P 500", cls: "index", source: "yahoo", symbol: "^GSPC", base: 0.7, rules: /S&P 500/i },
  NDX: { code: "NDX", name: "Nasdaq-100", cls: "index", source: "yahoo", symbol: "^NDX", base: 0.7, rules: /Nasdaq[- ]100/i },
  NG: { code: "NG", name: "Natural gas (front month)", cls: "futures", source: "yahoo", symbol: "NG=F", base: 0.6, rules: /natural gas/i },
}

export const LEVEL_SERIES: Record<string, string> = {
  KXBTCD: "BTC",
  KXBTC: "BTC",
  KXBTC15M: "BTC",
  KXETHD: "ETH",
  KXETH: "ETH",
  KXETH15M: "ETH",
  KXSOLD: "SOL",
  KXSOLE: "SOL",
  KXSOL15M: "SOL",
  KXXRPD: "XRP",
  KXXRP: "XRP",
  KXXRP15M: "XRP",
  KXDOGED: "DOGE",
  KXDOGE: "DOGE",
  KXDOGE15M: "DOGE",
  KXINXU: "SPX",
  KXINX: "SPX",
  KXNASDAQ100U: "NDX",
  KXNASDAQ100: "NDX",
  KXNATGASD: "NG",
}

/** The asset class of a level market's series (crypto, index, futures), or null for a series the model doesn't cover. */
export const levelAssetClass = (seriesTicker: string): AssetClass | null => {
  const code = LEVEL_SERIES[seriesTicker]
  return code ? (ASSETS[code]?.cls ?? null) : null
}

export type LevelSpec = {
  model: "levels"
  asset: Asset
  kind: "above" | "below" | "range"
  lo: number | null
  hi: number | null
  settle: Date
  /** A 15-minute up-or-down market (the strike is the price at the window's start). */
  fifteen: boolean
  label: string
}

const N = "\\$?([\\d,]+(?:\\.\\d+)?)"
const toNum = (s: string) => Number(s.replaceAll(",", ""))

/** The strike from the sub-title ("$69,250 or above", "$49,749.99 or below", "$69,000 to 69,249.99", "Above $3.500", "Target Price: $56,909.22") or the title. */
export const parseStrike = (sub: string | null, title: string): Pick<LevelSpec, "kind" | "lo" | "hi" | "label"> | null => {
  const s = (sub ?? "").trim()
  let m = new RegExp(`^${N} or above$`, "i").exec(s) ?? new RegExp(`^Above ${N}$`, "i").exec(s) ?? new RegExp(`^Target Price: ${N}$`, "i").exec(s)
  if (m) return { kind: "above", lo: toNum(m[1]!), hi: null, label: `≥ ${m[1]}` }
  m = new RegExp(`^${N} or below$`, "i").exec(s) ?? new RegExp(`^Below ${N}$`, "i").exec(s)
  if (m) return { kind: "below", lo: null, hi: toNum(m[1]!), label: `≤ ${m[1]}` }
  m = new RegExp(`^${N} to ${N}$`, "i").exec(s)
  if (m) return { kind: "range", lo: toNum(m[1]!), hi: toNum(m[2]!), label: `${m[1]}–${m[2]}` }
  m = new RegExp(`be between ${N} and ${N}`, "i").exec(title)
  if (m) return { kind: "range", lo: toNum(m[1]!), hi: toNum(m[2]!), label: `${m[1]}–${m[2]}` }
  m = new RegExp(`be above ${N}`, "i").exec(title)
  if (m) return { kind: "above", lo: toNum(m[1]!), hi: null, label: `≥ ${m[1]}` }
  m = new RegExp(`be below ${N}`, "i").exec(title)
  if (m) return { kind: "below", lo: null, hi: toNum(m[1]!), label: `≤ ${m[1]}` }
  return null
}

export const parseLevelMarket = (m: Pick<MarketDoc, "series_ticker" | "title" | "yes_sub_title" | "rules" | "close_time">): LevelSpec | null => {
  const code = LEVEL_SERIES[m.series_ticker]
  if (!code) return null
  const asset = ASSETS[code]!
  if (!asset.rules.test(m.rules ?? "")) return null
  const strike = parseStrike(m.yes_sub_title, m.title)
  if (!strike) return null
  const bad = (x: number | null) => x !== null && !(x > 0)
  if (bad(strike.lo) || bad(strike.hi) || (strike.lo !== null && strike.hi !== null && strike.hi <= strike.lo)) return null
  return { model: "levels", asset, ...strike, settle: new Date(m.close_time), fifteen: /15M$/.test(m.series_ticker) }
}

// ── Time and volatility ─────────────────────────────────────────────────────────────────────

/** The regular US equity session, by the New York clock (holidays are caught by Yahoo's session times). */
export const indexSessionOpen = (now: Date) => {
  const dow = new Date(`${marketDay(now)}T12:00:00Z`).getUTCDay()
  const hm = marketClock(now)
  return dow >= 1 && dow <= 5 && hm >= "09:30" && hm < "16:00"
}

/** CME energy futures: Sunday 18:00 to Friday 17:00 New York time, with a daily break at 17:00–18:00. */
export const futuresOpen = (now: Date) => {
  const dow = new Date(`${marketDay(now)}T12:00:00Z`).getUTCDay()
  const hm = marketClock(now)
  if (dow === 6) return false
  if (dow === 0) return hm >= "18:00"
  if (dow === 5) return hm < "17:00"
  return hm < "17:00" || hm >= "18:00"
}

export const yahooTrading = (symbol: string, now: Date) => (symbol.startsWith("^") ? indexSessionOpen(now) : futuresOpen(now))

/** A regular session's seconds in a year (252 days of 6.5 hours). */
export const SESSION_YEAR_SECONDS = 252 * 6.5 * 3600

/**
 * Annualized volatility from 5-minute bars, using only returns between bars exactly 5 minutes
 * apart (so overnight and weekend gaps don't count as one bar's move).
 */
export const vol5m = (bars: { t: number; close: number }[], secondsPerYear: number): { vol: number; n: number } | null => {
  const rets: number[] = []
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1]!
    const b = bars[i]!
    if (b.t - a.t === 300_000 && a.close > 0 && b.close > 0) rets.push(Math.log(b.close / a.close))
  }
  if (rets.length < 20) return null
  const sd = stdev(rets)
  return Number.isFinite(sd) ? { vol: sd * Math.sqrt(secondsPerYear / 300), n: rets.length } : null
}

/** Annualized volatility of evenly spaced closes. */
export const volOf = (closes: number[], secondsPerBar: number, secondsPerYear: number) =>
  vol5m(
    closes.map((close, i) => ({ t: i * 300_000, close })),
    (secondsPerYear * 300) / secondsPerBar,
  )

/** How many standard deviations the nearest strike edge is from the spot (tails beyond 1 get less trust). */
export const strikeDistance = (spot: number, spec: Pick<LevelSpec, "kind" | "lo" | "hi">, sigma: number, years: number) => {
  const sd = sigma * Math.sqrt(Math.max(years, 1e-9))
  const z = (k: number | null) => (k === null ? Infinity : Math.abs(Math.log(spot / k)) / sd)
  if (spec.kind === "range" && spec.lo !== null && spec.hi !== null && spot >= spec.lo && spot <= spec.hi) return 0
  return Math.min(z(spec.lo), z(spec.hi))
}

const MIN = 60_000

type Inputs = { spot: number; spotAt: Date; vol: number | null; n: number; years: number; session: Chart["session"] | null }

export class LevelsModel {
  constructor(
    private readonly kraken: KrakenFeed,
    private readonly yahoo: YahooFeed,
    private readonly settings: () => Settings,
  ) {}

  wants(specs: LevelSpec[]) {
    const kraken = new Set<string>()
    const yahoo = new Set<string>()
    for (const s of specs) (s.asset.source === "kraken" ? kraken : yahoo).add(s.asset.symbol)
    return { kraken: [...kraken], yahoo: [...yahoo] }
  }

  private inputs(spec: LevelSpec, now: Date): Inputs | null {
    const left = (spec.settle.getTime() - now.getTime()) / 1000
    if (left < 60) return null
    if (spec.asset.source === "kraken") {
      const spot = this.kraken.spot(spec.asset.symbol)
      if (!spot) return null
      // The larger of the last day's 5-minute and the last 30 days' hourly volatility: a calm day doesn't thin the tails.
      const day = vol5m(this.kraken.closes(spec.asset.symbol).map((close, i) => ({ t: i * 300_000, close })), YEAR_SECONDS)
      const month = volOf(this.kraken.hourlyCloses(spec.asset.symbol), 3600, YEAR_SECONDS)
      const vol = day || month ? Math.max(day?.vol ?? 0, month?.vol ?? 0) : null
      return { spot: spot.price, spotAt: spot.at, vol, n: (day?.n ?? 0) + (month?.n ?? 0), years: left / YEAR_SECONDS, session: null }
    }
    const chart = this.yahoo.chart(spec.asset.symbol)
    if (!chart) return null
    if (spec.asset.cls === "index") {
      // In session only, for a settlement within the same session.
      const s = chart.session
      const open = s ? now >= s.start && now < s.end : indexSessionOpen(now)
      if (!open || (s && spec.settle.getTime() > s.end.getTime() + MIN)) return null
      const v = vol5m(chart.bars, SESSION_YEAR_SECONDS)
      return { spot: chart.price, spotAt: chart.priceAt, vol: v?.vol ?? null, n: v?.n ?? 0, years: left / SESSION_YEAR_SECONDS, session: s }
    }
    const v = vol5m(chart.bars, YEAR_SECONDS)
    return { spot: chart.price, spotAt: chart.priceAt, vol: v?.vol ?? null, n: v?.n ?? 0, years: left / YEAR_SECONDS, session: chart.session }
  }

  price(spec: LevelSpec, now: Date): FairValue | null {
    const st = this.settings().models.levels
    if (!st.enabled) return null
    const x = this.inputs(spec, now)
    if (!x) return null
    const age = now.getTime() - x.spotAt.getTime()
    const maxAge = spec.fifteen ? 2 * MIN : spec.asset.cls === "crypto" ? 10 * MIN : 20 * MIN
    if (age > maxAge) return null
    const floor = (spec.asset.cls === "crypto" ? st.crypto_vol_floor_pct : st.index_vol_floor_pct) / 100
    const sigma = Math.max(floor, x.vol ?? 0)
    const p =
      spec.kind === "above"
        ? aboveProb(x.spot, spec.lo!, sigma, x.years)
        : spec.kind === "below"
          ? 1 - aboveProb(x.spot, spec.hi!, sigma, x.years)
          : rangeProb(x.spot, spec.lo!, spec.hi!, sigma, x.years)
    let confidence = spec.asset.base
    if (x.vol === null) confidence *= 0.8
    // A lognormal's tails are thin (Kalshi's crypto wings imply 85–100% vol where 60% was realized): far strikes get less trust.
    const distance = strikeDistance(x.spot, spec, sigma, x.years)
    if (distance > 1) confidence *= 0.75
    if (spec.fifteen) confidence = Math.min(confidence, 0.5) * (x.years * YEAR_SECONDS < 180 ? 0.6 : 1)
    if (age > 2 * MIN) confidence *= 0.85
    const minutesLeft = (spec.settle.getTime() - now.getTime()) / MIN
    if (!spec.fifteen && minutesLeft < 10) confidence *= 0.7 // the settlement average and the venue basis matter more than the model
    return {
      model: "levels",
      p_yes: Math.round(clampP(p) * 10_000) / 10_000,
      confidence: Math.round(confidence * 100) / 100,
      inputs: {
        asset: spec.asset.name,
        source: spec.asset.source === "kraken" ? "Kraken" : `Yahoo ${spec.asset.symbol}`,
        spot: round(x.spot),
        spot_age_s: Math.round(age / 1000),
        strike: spec.label,
        vol_pct: Math.round(sigma * 1000) / 10,
        realized_vol_pct: x.vol === null ? null : Math.round(x.vol * 1000) / 10,
        minutes_left: Math.round(minutesLeft),
        strike_sd: Math.round(distance * 100) / 100,
      },
      at: now,
    }
  }

  explain(spec: LevelSpec, now: Date): string {
    const head = `${spec.asset.name} ${spec.label} at ${formatDateTime(spec.settle)}${spec.fifteen ? " (15-minute market)" : ""}.`
    const fv = this.price(spec, now)
    if (!fv) {
      const why = spec.asset.cls === "index" ? "priced only during the regular session, for a settlement in the same session" : "no fresh spot price"
      return `${head} No model price now (${why}).`
    }
    const i = fv.inputs
    return `${head} Spot ${i.spot} (${i.source}, ${i.spot_age_s} s old), volatility ${i.vol_pct}% a year (realized ${i.realized_vol_pct ?? "n/a"}%), ${i.minutes_left} min left: Yes ${(fv.p_yes * 100).toFixed(1)}% (confidence ${fv.confidence}).`
  }
}

const round = (n: number) => (n >= 100 ? Math.round(n * 100) / 100 : Math.round(n * 1e6) / 1e6)
