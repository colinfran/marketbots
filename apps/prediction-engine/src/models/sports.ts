import { type FairValue, type MarketDoc, yesMid } from "@mb/prediction-core/markets"
import { americanToProb, clampP, devig, MARGIN_SD, normalCdf, TOTAL_SD, winProbFromSpread } from "@mb/prediction-core/models"
import type { Settings, SportsLeague } from "@mb/prediction-core/settings"
import { formatDateTime } from "@mb/prediction-core/time"
import { type BookLine, ESPN_LEAGUES, type EspnFeed, type Game } from "../feeds/espn"
import type { OddsApiFeed } from "../feeds/odds-api"
import { type GameMatch, matchGame, sideOf } from "./match"

/**
 * The sportsbook-consensus model (docs/plans/PREDICTION.md §3.1). Kalshi's full-game winner,
 * spread and total markets of the leagues in `models.sports.leagues` are matched to a game on
 * ESPN's scoreboard (teams and date) and priced from the books' line: winners from the de-vigged
 * moneyline (three-way for soccer, where Kalshi lists the tie), spreads and totals from a normal
 * margin or total around the book's number, centred by the prices at that number (soccer: two
 * Poisson scoring rates fitted to the moneyline and the total). Pre-game only unless
 * `models.sports.in_play_entries`.
 */

export const SPORTS_SERIES = /^KX(NFL|NCAAF|NBA|NCAAMB|NCAAWB|NHL|MLB|EPL|LALIGA|SERIEA|BUNDESLIGA|LIGUE1|MLS|UCL|LIGAMX)(GAME|SPREAD|TOTAL)$/

const LEAGUE_CODE: Record<string, SportsLeague> = {
  NFL: "nfl",
  NCAAF: "ncaaf",
  NBA: "nba",
  NCAAMB: "ncaab",
  NCAAWB: "wncaab",
  NHL: "nhl",
  MLB: "mlb",
  EPL: "epl",
  LALIGA: "laliga",
  SERIEA: "seriea",
  BUNDESLIGA: "bundesliga",
  LIGUE1: "ligue1",
  MLS: "mls",
  UCL: "ucl",
  LIGAMX: "ligamx",
}

export const LEAGUE_LABEL: Record<SportsLeague, string> = {
  nfl: "NFL",
  ncaaf: "College football",
  nba: "NBA",
  ncaab: "Men's college basketball",
  wncaab: "Women's college basketball",
  nhl: "NHL",
  mlb: "MLB",
  epl: "Premier League",
  laliga: "La Liga",
  seriea: "Serie A",
  bundesliga: "Bundesliga",
  ligue1: "Ligue 1",
  mls: "MLS",
  ucl: "Champions League",
  ligamx: "Liga MX",
}

type Sport = "football" | "basketball" | "hockey" | "baseball" | "soccer"

export const sportOf = (league: SportsLeague): Sport =>
  league === "nfl" || league === "ncaaf"
    ? "football"
    : league === "nba" || league === "ncaab" || league === "wncaab"
      ? "basketball"
      : league === "nhl"
        ? "hockey"
        : league === "mlb"
          ? "baseball"
          : "soccer"

const sdKey = (league: SportsLeague) => (sportOf(league) === "soccer" ? "soccer" : league === "wncaab" ? "ncaab" : league)

export type SportsSpec = {
  model: "sports"
  league: SportsLeague
  kind: "winner" | "tie" | "spread" | "total"
  /** The event's New York date from its ticker. */
  day: string | null
  /** The event ticker's team-code run ("PITJAC"). */
  codes: string | null
  /** The two teams as Kalshi writes them ("Dallas", "Seattle"). */
  teams: [string, string]
  /** The market's own team (winners and spreads) and its code. */
  label: string | null
  code: string | null
  /** The spread or total's number ("over 7.5"). */
  line: number | null
}

const MONTHS: Record<string, string> = { JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06", JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12" }

/** "KXNFLGAME-26DEC14PITJAC" → day 2026-12-14 and codes "PITJAC". */
export const parseEventTicker = (eventTicker: string): { day: string | null; codes: string | null } => {
  const part = eventTicker.split("-")[1] ?? ""
  const m = /^(\d{2})([A-Z]{3})(\d{2})(?:\d{4})?([A-Z0-9]*)$/.exec(part)
  if (!m || !MONTHS[m[2]!]) return { day: null, codes: null }
  return { day: `20${m[1]}-${MONTHS[m[2]!]}-${m[3]}`, codes: m[4] || null }
}

/** The two teams of a game from Kalshi's rules: "…in the Dallas vs Seattle Pro Football game originally scheduled…". */
export const parseTeams = (rules: string | null): [string, string] | null => {
  if (!rules) return null
  const i = rules.indexOf(" vs ")
  if (i < 0) return null
  const before = rules.slice(0, i)
  const j = before.lastIndexOf(" the ")
  const a = (j >= 0 ? before.slice(j + 5) : before).trim()
  const after = rules.slice(i + 4)
  const k = after.search(/ (?:game|match)\b/)
  if (k < 0) return null
  // Drop the league words between the second team and "game".
  const b = after
    .slice(0, k)
    .replace(/ (?:pro|professional|college|men's|women's|nfl|nba|nhl|mlb|mls|wnba|ncaa)\b.*$/i, "")
    .trim()
  return a && b ? [a, b] : null
}

export const parseSportsMarket = (m: Pick<MarketDoc, "_id" | "series_ticker" | "event_ticker" | "title" | "yes_sub_title" | "rules">): SportsSpec | null => {
  const sm = SPORTS_SERIES.exec(m.series_ticker)
  if (!sm) return null
  const league = LEAGUE_CODE[sm[1]!]!
  const type = sm[2]!
  const teams = parseTeams(m.rules)
  if (!teams) return null
  const { day, codes } = parseEventTicker(m.event_ticker)
  const suffix = m._id.split("-").at(-1) ?? ""
  const sub = m.yes_sub_title ?? ""
  const base: SportsSpec = { model: "sports", league, kind: "winner", day, codes, teams, label: null, code: null, line: null }
  if (type === "GAME") {
    if (suffix === "TIE" || /^tie\b/i.test(sub) || /^tie is\b/i.test(m.title)) return { ...base, kind: "tie" }
    const label = (sub || m.title.replace(/\s+wins\??$/i, "")).trim()
    return label ? { ...base, label, code: suffix || null } : null
  }
  if (type === "SPREAD") {
    const s = /^(.+?) wins by (?:over|more than) (\d+(?:\.\d+)?)/i.exec(sub) ?? /^(.+?) wins by (?:over|more than) (\d+(?:\.\d+)?)/i.exec(m.title)
    if (!s) return null
    return { ...base, kind: "spread", label: s[1]!.trim(), code: suffix.replace(/\d+$/, "") || null, line: Number(s[2]) }
  }
  const t = /over (\d+(?:\.\d+)?)/i.exec(sub) ?? /over (\d+(?:\.\d+)?)/i.exec(m.title)
  if (!t || /\b(1st|2nd|first|second|half|quarter|period)\b/i.test(m.title)) return null
  return { ...base, kind: "total", line: Number(t[1]) }
}

// ── Pricing math ────────────────────────────────────────────────────────────────────────────

/** The inverse of the standard normal CDF, by bisection (fine for a few hundred calls a minute). */
export const normalInv = (p: number): number => {
  const q = clampP(p, 1e-9, 1 - 1e-9)
  let lo = -10
  let hi = 10
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (normalCdf(mid) < q) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

const pair = (a: number | null, b: number | null): [number, number] | null => {
  if (a === null || b === null) return null
  const pa = americanToProb(a)
  const pb = americanToProb(b)
  const d = pa !== null && pb !== null ? devig([pa, pb]) : null
  return d ? [d[0]!, d[1]!] : null
}

/** What a book's line says about one game: win probabilities, the expected home margin and total. */
export type LineView = { pHome: number; pAway: number; pDraw: number | null; margin: number | null; total: number | null }

export const viewOf = (line: BookLine, league: SportsLeague): LineView | null => {
  const soccer = sportOf(league) === "soccer"
  const sd = MARGIN_SD[sdKey(league)]!
  const tsd = TOTAL_SD[sdKey(league)]!
  let pHome: number | null = null
  let pAway: number | null = null
  let pDraw: number | null = null
  const { home, away, draw } = line.ml
  if (home !== null && away !== null) {
    const imp = soccer ? [home, away, draw] : [home, away]
    const probs = imp.every((x) => x !== null) ? imp.map((x) => americanToProb(x!)) : null
    const d = probs && probs.every((x) => x !== null) ? devig(probs as number[]) : null
    if (d) [pHome, pAway, pDraw] = [d[0]!, d[1]!, soccer ? d[2]! : null]
  }
  let margin: number | null = null
  if (line.spread && !soccer) {
    const cover = pair(line.spread.homeOdds, line.spread.awayOdds)
    margin = -line.spread.home + (cover ? sd * normalInv(cover[0]) : 0)
    if (pHome === null) {
      pHome = winProbFromSpread(line.spread.home, sd)
      pAway = 1 - pHome
    }
  } else if (pHome !== null && !soccer) margin = sd * normalInv(pHome)
  let total: number | null = null
  if (line.total) {
    const ou = pair(line.total.overOdds, line.total.underOdds)
    total = soccer ? null : line.total.line + (ou ? tsd * normalInv(ou[0]) : 0)
  }
  if (pHome === null || pAway === null) return null
  return { pHome, pAway, pDraw, margin, total }
}

// ── Soccer: two Poisson scoring rates ───────────────────────────────────────────────────────

const MAX_GOALS = 15

const poissonPmf = (lambda: number) => {
  const out = [Math.exp(-lambda)]
  for (let k = 1; k <= MAX_GOALS; k++) out.push((out[k - 1]! * lambda) / k)
  return out
}

/** P(home − away = d) for d in −MAX..MAX, as a map from d + MAX_GOALS. */
const diffDist = (lh: number, la: number) => {
  const ph = poissonPmf(lh)
  const pa = poissonPmf(la)
  const out = new Array<number>(2 * MAX_GOALS + 1).fill(0)
  for (let i = 0; i <= MAX_GOALS; i++) for (let j = 0; j <= MAX_GOALS; j++) out[i - j + MAX_GOALS]! += ph[i]! * pa[j]!
  return out
}

const outcomes = (lh: number, la: number) => {
  const d = diffDist(lh, la)
  let home = 0
  let draw = 0
  let away = 0
  d.forEach((p, i) => {
    if (i > MAX_GOALS) home += p
    else if (i === MAX_GOALS) draw += p
    else away += p
  })
  return { home, draw, away }
}

/** P(total goals > line) for a Poisson total. */
const overPoisson = (mu: number, line: number) => {
  const pmf = poissonPmf(mu)
  let under = 0
  for (let k = 0; k <= Math.floor(line); k++) under += pmf[k]!
  return 1 - under
}

const bisect = (f: (x: number) => number, lo: number, hi: number) => {
  // f increasing on [lo, hi]: the root of f.
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2
    if (f(mid) < 0) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

/**
 * The two scoring rates that reproduce the de-vigged 1X2 (and the total's over price, when the
 * book has one): the split from home − away, the total from the over price or else from the draw.
 */
export const fitPoisson = (p: { home: number; draw: number; away: number }, total?: { line: number; pOver: number } | null) => {
  const splitFor = (mu: number) =>
    bisect(
      (s) => {
        const o = outcomes(mu * s, mu * (1 - s))
        return o.home - o.away - (p.home - p.away)
      },
      0.02,
      0.98,
    )
  let mu: number
  if (total) mu = bisect((m) => overPoisson(m, total.line) - total.pOver, 0.2, 8)
  // The draw falls as the total rises (for a given split).
  else
    mu = bisect(
      (m) => {
        const s = splitFor(m)
        return p.draw - outcomes(m * s, m * (1 - s)).draw
      },
      0.3,
      7,
    )
  const s = splitFor(mu)
  return { home: mu * s, away: mu * (1 - s) }
}

/** P(team wins by more than `line` goals) and P(total > line) from the fitted rates. */
export const soccerMarginProb = (rates: { home: number; away: number }, side: "home" | "away", line: number) => {
  const d = diffDist(rates.home, rates.away)
  let p = 0
  d.forEach((x, i) => {
    const diff = i - MAX_GOALS
    if ((side === "home" ? diff : -diff) > line) p += x
  })
  return clampP(p)
}

export const soccerTotalProb = (rates: { home: number; away: number }, line: number) => clampP(overPoisson(rates.home + rates.away, line))

// ── The model ───────────────────────────────────────────────────────────────────────────────

const HOUR = 3_600_000

type Matched = { match: GameMatch; source: "espn" | "odds-api" }

export class SportsModel {
  private cache = new Map<string, { v: string; espn: GameMatch | null; odds: GameMatch | null }>()
  /** Per line object (lines are replaced, never changed, when a feed reads them again). */
  private views = new WeakMap<BookLine, { view: LineView | null; rates?: { home: number; away: number } }>()

  constructor(
    private readonly espn: EspnFeed,
    private readonly odds: OddsApiFeed,
    private readonly settings: () => Settings,
  ) {}

  /** The leagues and dates the universe's sports markets need (only leagues switched on). */
  wants(specs: SportsSpec[]): { boards: Map<SportsLeague, Set<string>>; oddsLeagues: SportsLeague[] } {
    const on = new Set(this.settings().models.sports.leagues)
    const boards = new Map<SportsLeague, Set<string>>()
    const counts = new Map<SportsLeague, number>()
    for (const s of specs) {
      if (!on.has(s.league) || !s.day) continue
      if (!boards.has(s.league)) boards.set(s.league, new Set())
      boards.get(s.league)!.add(s.day)
      counts.set(s.league, (counts.get(s.league) ?? 0) + 1)
    }
    const oddsLeagues = [...counts.entries()]
      .filter(([l]) => !ESPN_LEAGUES[l].lines)
      .sort((a, b) => b[1] - a[1])
      .map(([l]) => l)
    return { boards, oddsLeagues }
  }

  private matches(eventTicker: string, spec: SportsSpec, now: Date) {
    const v = `${this.espn.version}:${this.odds.version}`
    const hit = this.cache.get(eventTicker)
    if (hit && hit.v === v) return hit
    const [a, b] = spec.teams
    const espn = matchGame(this.espn.games(spec.league), a, b, spec.day, spec.codes)
    const odds = this.odds.enabled ? matchGame(this.odds.games(spec.league, now), a, b, spec.day) : null
    const out = { v, espn, odds }
    this.cache.set(eventTicker, out)
    if (this.cache.size > 20_000) this.cache.clear()
    return out
  }

  /** The game and the line to price from: ESPN's (DraftKings) when it has one, else The Odds API's consensus. */
  private lineFor(m: MarketDoc, spec: SportsSpec, now: Date): { game: Game; matched: Matched; line: BookLine | null; lineSource: Matched | null } | null {
    const { espn, odds } = this.matches(m.event_ticker, spec, now)
    const base: Matched | null = espn ? { match: espn, source: "espn" } : odds ? { match: odds, source: "odds-api" } : null
    if (!base) return null
    const lineSource: Matched | null = espn?.game.line ? { match: espn, source: "espn" } : odds?.game.line ? { match: odds, source: "odds-api" } : null
    return { game: base.match.game, matched: base, line: lineSource?.match.game.line ?? null, lineSource }
  }

  /** Whether the market's game has started (ESPN's state, or its start time); null when no game matched. */
  inPlay(m: MarketDoc, spec: SportsSpec, now: Date): boolean | null {
    const { espn, odds } = this.matches(m.event_ticker, spec, now)
    const g = (espn ?? odds)?.game
    if (!g) return null
    return g.state !== "pre" || now.getTime() >= g.start.getTime()
  }

  price(m: MarketDoc, spec: SportsSpec, now: Date, focus: boolean): FairValue | null {
    const st = this.settings().models.sports
    if (!st.enabled || !st.leagues.includes(spec.league)) return null
    if ((spec.kind === "spread" || spec.kind === "total") && !st.spreads_and_totals) return null
    const found = this.lineFor(m, spec, now)
    if (!found || !found.line || !found.lineSource) return null
    const { game, line, lineSource } = found
    const started = game.state !== "pre" || now.getTime() >= game.start.getTime()
    if (game.state === "post") return null
    if (started && !st.in_play_entries) return null

    // Ask The Odds API for a fresh line before a game that matters.
    if (lineSource.source === "odds-api" && game.start.getTime() - now.getTime() < 3 * HOUR && game.start.getTime() > now.getTime()) {
      const mid = yesMid(m)
      if (focus || (mid !== null && Math.abs(mid - 0.5) < 0.45)) this.odds.requestRefresh(spec.league)
    }

    let memo = this.views.get(line)
    if (!memo) {
      memo = { view: viewOf(line, spec.league) }
      this.views.set(line, memo)
    }
    const view = memo.view
    if (!view) return null
    const soccer = sportOf(spec.league) === "soccer"
    const aIsHome = lineSource.match.aIsHome
    const homeLabel = aIsHome ? spec.teams[0] : spec.teams[1]
    let side: "home" | "away" | null = null
    if (spec.label) {
      side = sideOf(lineSource.match, spec.label, spec.code)
      if (!side) return null
    }

    let p: number | null = null
    let base = 0.85
    const inputs: FairValue["inputs"] = {
      game: `${game.away.name || game.away.location} at ${game.home.name || game.home.location}`,
      start: game.start.toISOString(),
      book: line.provider,
      ml: line.ml.home !== null ? `home ${fmtOdds(line.ml.home)} / away ${fmtOdds(line.ml.away)}${line.ml.draw !== null ? ` / draw ${fmtOdds(line.ml.draw)}` : ""}` : null,
    }
    if (spec.kind === "winner") {
      p = side === "home" ? view.pHome : view.pAway
      if (line.ml.home === null) base = 0.7 // from the spread alone
    } else if (spec.kind === "tie") {
      if (!soccer || view.pDraw === null) return null
      p = view.pDraw
    } else if (soccer) {
      const pOver = line.total ? pair(line.total.overOdds, line.total.underOdds)?.[0] : null
      memo.rates ??= fitPoisson({ home: view.pHome, draw: view.pDraw ?? 0.26, away: view.pAway }, line.total && pOver ? { line: line.total.line, pOver } : null)
      const rates = memo.rates
      inputs.rates = `home ${rates.home.toFixed(2)}, away ${rates.away.toFixed(2)} goals`
      p = spec.kind === "spread" ? soccerMarginProb(rates, side!, spec.line!) : soccerTotalProb(rates, spec.line!)
      base = 0.6
    } else if (spec.kind === "spread") {
      if (view.margin === null) return null
      const sd = MARGIN_SD[sdKey(spec.league)]!
      const mu = side === "home" ? view.margin : -view.margin
      p = clampP(1 - normalCdf((spec.line! - mu) / sd))
      inputs.spread = line.spread ? `home ${fmtLine(line.spread.home)}` : null
      inputs.expected_margin = round1(mu)
      // Pinned by the book's prices near its own number; further out the normal misses the key numbers (NFL 3 and 7).
      const off = line.spread ? Math.abs(spec.line! - (side === "home" ? -line.spread.home : line.spread.home)) : Infinity
      base = sportOf(spec.league) === "hockey" ? 0.55 : off <= 1.5 ? 0.65 : 0.5
    } else {
      if (view.total === null) return null
      const sd = TOTAL_SD[sdKey(spec.league)]!
      p = clampP(1 - normalCdf((spec.line! - view.total) / sd))
      inputs.total = line.total ? line.total.line : null
      inputs.expected_total = round1(view.total)
      const off = line.total ? Math.abs(spec.line! - line.total.line) : Infinity
      base = sportOf(spec.league) === "hockey" ? 0.55 : off <= 3 ? 0.65 : 0.55
    }
    if (p === null || !Number.isFinite(p)) return null

    let confidence = base * (0.7 + 0.3 * lineSource.match.quality)
    if (line.books >= 3) confidence = Math.min(1, confidence + 0.05)
    const age = now.getTime() - line.at.getTime()
    if (lineSource.source === "espn") {
      const boardAge = this.espn.boardAge(spec.league, spec.day ?? "", now) ?? age
      if (boardAge > 6 * HOUR) return null
      if (boardAge > 30 * 60_000) confidence *= 0.9
    } else if (age > 12 * HOUR) confidence *= 0.75
    else if (age > 6 * HOUR) confidence *= 0.9
    if (started) confidence *= 0.5
    inputs.home = homeLabel
    inputs.line_age_min = Math.round(age / 60_000)
    if (spec.line !== null) inputs.kalshi_line = spec.line
    return { model: "sports", p_yes: round4(p), confidence: round2(Math.max(0, Math.min(1, confidence))), inputs, at: now }
  }

  explain(m: MarketDoc, spec: SportsSpec, now: Date): string {
    const found = this.lineFor(m, spec, now)
    const head = `${LEAGUE_LABEL[spec.league]}: ${spec.teams[0]} vs ${spec.teams[1]} (${spec.day ?? "date unknown"})`
    if (!found) return `${head}. No game found on ESPN${this.odds.enabled ? " or The Odds API" : ""} for these teams and date.`
    const g = found.game
    const parts = [
      `${head} = ${g.away.name || g.away.location} at ${g.home.name || g.home.location}, ${formatDateTime(g.start)}, ${g.state === "pre" ? "not started" : g.state === "in" ? `in play (${g.detail})` : `final (${g.detail})`}${g.score.home !== null && g.state !== "pre" ? `, score ${g.away.abbr || "away"} ${g.score.away}–${g.score.home} ${g.home.abbr || "home"}` : ""}.`,
    ]
    const l = found.line
    if (!l) parts.push(`No line yet (${ESPN_LEAGUES[spec.league].lines ? "ESPN shows none" : this.odds.enabled ? "The Odds API hasn't listed it" : "needs The Odds API key"}).`)
    else {
      parts.push(
        `${l.provider}: moneyline home ${fmtOdds(l.ml.home)}, away ${fmtOdds(l.ml.away)}${l.ml.draw !== null ? `, draw ${fmtOdds(l.ml.draw)}` : ""}` +
          `${l.spread ? `; spread home ${fmtLine(l.spread.home)}` : ""}${l.total ? `; total ${l.total.line}` : ""} (read ${Math.round((now.getTime() - l.at.getTime()) / 60_000)} min ago).`,
      )
      const v = viewOf(l, spec.league)
      if (v) parts.push(`De-vigged: home ${pct(v.pHome)}, away ${pct(v.pAway)}${v.pDraw !== null ? `, draw ${pct(v.pDraw)}` : ""}.`)
    }
    const fv = this.price(m, spec, now, false)
    parts.push(fv ? `Model: Yes ${pct(fv.p_yes)} (confidence ${fv.confidence}).` : "No model price for this market now.")
    return parts.join(" ")
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10
const round2 = (n: number) => Math.round(n * 100) / 100
const round4 = (n: number) => Math.round(n * 10_000) / 10_000
const pct = (p: number) => `${(p * 100).toFixed(1)}%`
const fmtOdds = (o: number | null) => (o === null ? "—" : o > 0 ? `+${o}` : String(o))
const fmtLine = (n: number) => (n > 0 ? `+${n}` : String(n))
