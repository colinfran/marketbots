import type { Logger } from "@mb/engine-kit/log"
import { devig } from "@mb/prediction-core/models"
import type { SportsLeague } from "@mb/prediction-core/settings"
import { marketDay } from "@mb/prediction-core/time"
import type { BookLine, Game, Team } from "./espn"
import { errorText, type Fetch, FeedStatus, num, parseJson } from "./feed"

/**
 * The Odds API (https://the-odds-api.com, free plan: 500 credits a month, needs ODDS_API_KEY):
 * sportsbook lines for the leagues ESPN shows none for (NBA, NHL, college basketball, MLB). A pull
 * costs one credit per market type (h2h, spreads, totals) for the one region asked for. The feed
 * pulls each wanted league once a New York day, refreshes a league before the start of a game the
 * models flagged (held, or with an edge), and never spends more than
 * `models.sports.odds_api_daily_credits` a day; the answer's x-requests-* headers keep the count.
 * The key is never logged: errors are scrubbed of it.
 */

export const ODDS_API_SPORTS: Record<SportsLeague, string> = {
  nfl: "americanfootball_nfl",
  ncaaf: "americanfootball_ncaaf",
  nba: "basketball_nba",
  ncaab: "basketball_ncaab",
  wncaab: "basketball_wncaab",
  nhl: "icehockey_nhl",
  mlb: "baseball_mlb",
  epl: "soccer_epl",
  laliga: "soccer_spain_la_liga",
  seriea: "soccer_italy_serie_a",
  bundesliga: "soccer_germany_bundesliga",
  ligue1: "soccer_france_ligue_one",
  mls: "soccer_usa_mls",
  ucl: "soccer_uefa_champs_league",
  ligamx: "soccer_mexico_ligamx",
}

export const oddsApiUrl = (league: SportsLeague, key: string, markets: string) =>
  `https://api.the-odds-api.com/v4/sports/${ODDS_API_SPORTS[league]}/odds?regions=us&markets=${markets}&oddsFormat=american&apiKey=${encodeURIComponent(key)}`

type RawOutcome = { name?: string; price?: number; point?: number }
type RawMarket = { key?: string; last_update?: string; outcomes?: RawOutcome[] }
type RawBook = { key?: string; title?: string; last_update?: string; markets?: RawMarket[] }
type RawEvent = { id?: string; sport_key?: string; commence_time?: string; home_team?: string; away_team?: string; bookmakers?: RawBook[] }

const americanToP = (o: number) => (o < 0 ? -o / (-o + 100) : 100 / (o + 100))

/** A no-vig probability as fair American odds (so a consensus can travel as a BookLine). */
export const fairAmerican = (p: number) => Math.round(p >= 0.5 ? (-100 * p) / (1 - p) : (100 * (1 - p)) / p)

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length

const teamOf = (name: string): Team => ({ id: "", abbr: "", name, short: "", location: "", nickname: "" })

/**
 * One event's books as a consensus line: each book's moneyline de-vigged then averaged; the
 * median spread and total, priced from the books that offer exactly that number.
 */
export const consensusLine = (ev: RawEvent, fallbackAt: Date): BookLine | null => {
  const home = ev.home_team ?? ""
  const away = ev.away_team ?? ""
  const books = (ev.bookmakers ?? []).filter((b) => Array.isArray(b.markets))
  if (!books.length) return null
  const market = (b: RawBook, key: string) => b.markets?.find((m) => m.key === key)?.outcomes ?? []

  const mlRows: number[][] = []
  for (const b of books) {
    const outs = market(b, "h2h")
    const h = outs.find((o) => o.name === home)?.price
    const a = outs.find((o) => o.name === away)?.price
    const d = outs.find((o) => o.name === "Draw")?.price
    if (typeof h !== "number" || typeof a !== "number") continue
    const implied = typeof d === "number" ? [americanToP(h), americanToP(a), americanToP(d)] : [americanToP(h), americanToP(a)]
    const fair = devig(implied)
    if (fair) mlRows.push(fair)
  }
  const width = mlRows.length ? Math.min(...mlRows.map((r) => r.length)) : 0
  const ml =
    mlRows.length && width >= 2
      ? {
          home: fairAmerican(mean(mlRows.map((r) => r[0]!))),
          away: fairAmerican(mean(mlRows.map((r) => r[1]!))),
          draw: width === 3 ? fairAmerican(mean(mlRows.map((r) => r[2]!))) : null,
        }
      : { home: null, away: null, draw: null }

  const pairAt = (key: string, aName: string, bName: string, point: (o: RawOutcome) => number | null) => {
    const rows = books
      .map((b) => {
        const outs = market(b, key)
        const x = outs.find((o) => o.name === aName)
        const y = outs.find((o) => o.name === bName)
        const px = x ? point(x) : null
        return x && y && px !== null && typeof x.price === "number" && typeof y.price === "number" ? { point: px, a: x.price, b: y.price } : null
      })
      .filter((r): r is { point: number; a: number; b: number } => r !== null)
    if (!rows.length) return null
    const line = median(rows.map((r) => r.point))
    const at = rows.filter((r) => r.point === line)
    const probs = at.map((r) => devig([americanToP(r.a), americanToP(r.b)])).filter((p): p is number[] => p !== null)
    const pa = probs.length ? mean(probs.map((p) => p[0]!)) : null
    return { line, aOdds: pa === null ? null : fairAmerican(pa), bOdds: pa === null ? null : fairAmerican(1 - pa) }
  }
  const sp = pairAt("spreads", home, away, (o) => num(o.point))
  const tt = pairAt("totals", "Over", "Under", (o) => num(o.point))

  const updates = books.map((b) => Date.parse(b.last_update ?? "")).filter((t) => Number.isFinite(t))
  const at = updates.length ? new Date(Math.max(...updates)) : fallbackAt
  if (ml.home === null && !sp && !tt) return null
  return {
    provider: `${books.length} books (The Odds API)`,
    ml,
    spread: sp ? { home: sp.line, homeOdds: sp.aOdds, awayOdds: sp.bOdds } : null,
    total: tt && tt.line > 0 ? { line: tt.line, overOdds: tt.aOdds, underOdds: tt.bOdds } : null,
    books: books.length,
    at,
  }
}

/** The odds endpoint's answer as games (team names only; ESPN-style ids and codes are blank). */
export const parseOddsEvents = (body: unknown, league: SportsLeague, at: Date): Game[] => {
  if (!Array.isArray(body)) return []
  const out: Game[] = []
  for (const raw of body as RawEvent[]) {
    const start = new Date(raw.commence_time ?? "")
    if (!raw.home_team || !raw.away_team || Number.isNaN(start.getTime())) continue
    out.push({
      id: raw.id ?? `${raw.home_team}-${raw.away_team}-${raw.commence_time}`,
      league,
      start,
      state: start.getTime() > at.getTime() ? "pre" : "in",
      detail: "",
      home: teamOf(raw.home_team),
      away: teamOf(raw.away_team),
      neutral: false,
      score: { home: null, away: null },
      line: consensusLine(raw, at),
    })
  }
  return out
}

/** Somewhere to keep the day's spend and the last pull per league across restarts (A's `cache` collection). */
export type KeyValueStore = {
  get: (key: string) => Promise<unknown>
  set: (key: string, value: unknown) => Promise<void>
}

type Usage = { day: string; used: number; remaining: number | null }
type Pull = { at: string; games: Game[] }

const HOUR = 3_600_000
/** A refresh needs the league's last pull to be at least this old. */
const REFRESH_AFTER = 3 * HOUR
/** Lines this old are dropped. */
export const ODDS_MAX_AGE = 30 * HOUR

export type OddsApiDeps = {
  request: Fetch
  log: Logger
  key: string | null
  dailyCredits: () => number
  spreadsAndTotals: () => boolean
  store?: KeyValueStore
}

export class OddsApiFeed {
  readonly status = new FeedStatus()
  private readonly pulls = new Map<SportsLeague, { at: Date; games: Game[] }>()
  private wanted: SportsLeague[] = []
  private readonly refresh = new Set<SportsLeague>()
  private usage: Usage = { day: "", used: 0, remaining: null }
  private loaded = false
  private readonly loadedLeagues = new Set<SportsLeague>()
  private busy = false
  version = 0

  constructor(private readonly d: OddsApiDeps) {
    if (!d.key) this.status.disable("no ODDS_API_KEY")
  }

  get enabled() {
    return Boolean(this.d.key)
  }

  /** The leagues to pull, busiest first. */
  want(leagues: SportsLeague[]) {
    this.wanted = leagues
  }

  /** Asks for a fresh pull of a league before a game the models flagged. */
  requestRefresh(league: SportsLeague) {
    if (this.wanted.includes(league)) this.refresh.add(league)
  }

  games(league: SportsLeague, now: Date): Game[] {
    const p = this.pulls.get(league)
    return p && now.getTime() - p.at.getTime() < ODDS_MAX_AGE ? p.games : []
  }

  pulledAt(league: SportsLeague): Date | null {
    return this.pulls.get(league)?.at ?? null
  }

  spentToday(now: Date) {
    return this.usage.day === marketDay(now) ? this.usage.used : 0
  }

  get remaining() {
    return this.usage.remaining
  }

  private cost() {
    return this.d.spreadsAndTotals() ? 3 : 1
  }

  /** The saved spend once, and each league's saved pull the first time it is wanted. */
  private async load() {
    if (!this.d.store) return
    try {
      if (!this.loaded) {
        this.loaded = true
        const u = (await this.d.store.get("odds-api:usage")) as Usage | null
        if (u && typeof u.day === "string" && typeof u.used === "number") this.usage = u
      }
      for (const league of this.wanted) {
        if (this.loadedLeagues.has(league)) continue
        this.loadedLeagues.add(league)
        const p = (await this.d.store.get(`odds-api:${league}`)) as Pull | null
        if (p && Array.isArray(p.games) && !this.pulls.has(league)) {
          const games = p.games.map((g) => ({ ...g, start: new Date(g.start), line: g.line ? { ...g.line, at: new Date(g.line.at) } : null }))
          this.pulls.set(league, { at: new Date(p.at), games })
          this.version++
        }
      }
    } catch (error) {
      this.d.log.warn("odds api: could not load the saved usage", { error })
    }
  }

  async tick(now: Date) {
    if (!this.d.key || this.busy) return
    this.busy = true
    try {
      await this.load()
      const today = marketDay(now)
      if (this.usage.day !== today) this.usage = { day: today, used: 0, remaining: this.usage.remaining }
      const cost = this.cost()
      const budget = this.d.dailyCredits() - this.usage.used
      const left = this.usage.remaining
      if (cost > budget || (left !== null && cost > left)) {
        this.status.detail(`${this.usage.used} credits spent today (cap ${this.d.dailyCredits()}), ${left ?? "?"} left this month`)
        return
      }
      // The day's first pull per league, oldest (or never) pulled first; then refreshes asked for.
      const pulledAt = (l: SportsLeague) => this.pulls.get(l)?.at.getTime() ?? 0
      const daily = this.wanted.filter((l) => !this.pulls.has(l) || marketDay(this.pulls.get(l)!.at) !== today).sort((a, b) => pulledAt(a) - pulledAt(b))
      const pick = daily[0] ?? this.wanted.find((l) => this.refresh.has(l) && now.getTime() - pulledAt(l) >= REFRESH_AFTER)
      if (!pick) return
      this.refresh.delete(pick)
      await this.pull(pick, now)
    } finally {
      this.busy = false
    }
  }

  private async pull(league: SportsLeague, now: Date) {
    const markets = this.d.spreadsAndTotals() ? "h2h,spreads,totals" : "h2h"
    try {
      const { text, headers } = await this.d.request(oddsApiUrl(league, this.d.key!, markets), { timeoutMs: 20_000, attempts: 2 })
      const last = num(headers.get("x-requests-last"))
      const remaining = num(headers.get("x-requests-remaining"))
      this.usage = { day: marketDay(now), used: this.usage.used + (last ?? this.cost()), remaining: remaining ?? this.usage.remaining }
      const games = parseOddsEvents(parseJson(text, "The Odds API"), league, now)
      this.pulls.set(league, { at: now, games })
      this.version++
      this.status.ok(now, `${this.usage.used} credits today, ${this.usage.remaining ?? "?"} left`)
      this.d.log.info("odds api pulled", { league, games: games.length, credits: last, remaining })
      if (this.d.store) {
        await this.d.store.set("odds-api:usage", this.usage)
        await this.d.store.set(`odds-api:${league}`, { at: now.toISOString(), games } satisfies Pull)
      }
    } catch (error) {
      // A failed pull may still have cost credits; count one so a broken key can't loop.
      this.usage = { ...this.usage, day: marketDay(now), used: this.usage.used + 1 }
      const message = this.scrub(errorText(error))
      this.status.fail(message)
      this.d.log.warn("odds api pull failed", { league, error: message })
    }
  }

  private scrub(text: string) {
    return this.d.key ? text.split(this.d.key).join("[key]") : text
  }

  /** Loads a league's games directly (tests). */
  setGames(league: SportsLeague, games: Game[], at: Date) {
    this.pulls.set(league, { at, games })
    this.version++
  }
}
