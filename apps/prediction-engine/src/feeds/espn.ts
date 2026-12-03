import type { Logger } from "@mb/engine-kit/log"
import type { SportsLeague } from "@mb/prediction-core/settings"
import { marketDay } from "@mb/prediction-core/time"
import { compactDay, type Fetch, FeedStatus, num, parseJson, Schedule } from "./feed"

/**
 * ESPN's public scoreboards (unofficial, no key): every game of a league on a date, its state
 * (pre-game, in play, final) and, for the NFL, college football and soccer, DraftKings' moneyline,
 * spread and total (docs/plans/PREDICTION.md §3.1). One request per league and New York date
 * (date ranges answer 400 since 2026-12); polled every 5 minutes for today and tomorrow, every
 * minute when a game is about to start, every 30 minutes further out.
 */

export type GameState = "pre" | "in" | "post"

export type Team = {
  id: string
  abbr: string
  /** "Kansas City Chiefs" */
  name: string
  /** "Chiefs" (ESPN's short display name: "N Dakota St", "Spurs") */
  short: string
  /** "Kansas City" */
  location: string
  /** "Chiefs" */
  nickname: string
}

/** A sportsbook's current line, American odds. `spread` is the home side's (negative: home favored). */
export type BookLine = {
  provider: string
  ml: { home: number | null; away: number | null; draw: number | null }
  spread: { home: number; homeOdds: number | null; awayOdds: number | null } | null
  total: { line: number; overOdds: number | null; underOdds: number | null } | null
  /** How many books the line summarizes (1 for ESPN's DraftKings). */
  books: number
  /** When the line was read (or the books' own last update). */
  at: Date
}

export type Game = {
  id: string
  league: SportsLeague
  start: Date
  state: GameState
  detail: string
  home: Team
  away: Team
  neutral: boolean
  score: { home: number | null; away: number | null }
  line: BookLine | null
}

type LeagueSpec = { path: string; queries: string[]; lines: boolean }

/** ESPN's path per league, the query variants a date needs, and whether ESPN carries lines for it. */
export const ESPN_LEAGUES: Record<SportsLeague, LeagueSpec> = {
  nfl: { path: "football/nfl", queries: [""], lines: true },
  // FBS and FCS separately: without `groups` only the featured games come back.
  ncaaf: { path: "football/college-football", queries: ["&groups=80&limit=300", "&groups=81&limit=300"], lines: true },
  nba: { path: "basketball/nba", queries: [""], lines: false },
  ncaab: { path: "basketball/mens-college-basketball", queries: ["&groups=50&limit=500"], lines: false },
  wncaab: { path: "basketball/womens-college-basketball", queries: ["&groups=50&limit=500"], lines: false },
  nhl: { path: "hockey/nhl", queries: [""], lines: false },
  mlb: { path: "baseball/mlb", queries: [""], lines: false },
  epl: { path: "soccer/eng.1", queries: [""], lines: true },
  laliga: { path: "soccer/esp.1", queries: [""], lines: true },
  seriea: { path: "soccer/ita.1", queries: [""], lines: true },
  bundesliga: { path: "soccer/ger.1", queries: [""], lines: true },
  ligue1: { path: "soccer/fra.1", queries: [""], lines: true },
  mls: { path: "soccer/usa.1", queries: [""], lines: true },
  ucl: { path: "soccer/uefa.champions", queries: [""], lines: true },
  ligamx: { path: "soccer/mex.1", queries: [""], lines: true },
}

export const espnUrl = (league: SportsLeague, day: string, query = "") =>
  `https://site.api.espn.com/apis/site/v2/sports/${ESPN_LEAGUES[league].path}/scoreboard?dates=${compactDay(day)}${query}`

// ── Parsing ─────────────────────────────────────────────────────────────────────────────────

type Raw = Record<string, unknown>
const obj = (x: unknown): Raw => (x && typeof x === "object" ? (x as Raw) : {})
const str = (x: unknown) => (typeof x === "string" ? x : typeof x === "number" ? String(x) : "")

/** "+102", "-120", "EVEN", 102 → American odds; null for anything else. */
export const parseAmerican = (x: unknown): number | null => {
  if (typeof x === "string" && /^\s*(even|ev)\s*$/i.test(x)) return 100
  const n = num(x)
  return n !== null && Math.abs(n) >= 100 ? n : null
}

/** "o42.5", "u42.5", "+1.5", "-3", "PK" → the number. */
export const parseLine = (x: unknown): number | null => {
  if (typeof x === "string") {
    const s = x.trim().toLowerCase()
    if (s === "pk" || s === "pick" || s === "even") return 0
    return num(s.replace(/^[ou]/, ""))
  }
  return num(x)
}

/** A side's current value: ESPN nests it as { close, open } (close = now), sometimes { current }. */
const current = (side: unknown): Raw => {
  const s = obj(side)
  return obj(s.close ?? s.current ?? s.open)
}

const parseTeam = (t: unknown): Team => {
  const r = obj(t)
  return {
    id: str(r.id),
    abbr: str(r.abbreviation),
    name: str(r.displayName),
    short: str(r.shortDisplayName),
    location: str(r.location),
    nickname: str(r.name),
  }
}

/** ESPN's first odds entry (DraftKings) as a BookLine; null when it carries nothing usable. */
export const parseEspnOdds = (odds: unknown, at: Date): BookLine | null => {
  const list = Array.isArray(odds) ? odds : []
  const o = obj(list.find((x) => x && typeof x === "object"))
  if (!Object.keys(o).length) return null
  const ml = obj(o.moneyline)
  const home = parseAmerican(current(ml.home).odds) ?? parseAmerican(obj(o.homeTeamOdds).moneyLine)
  const away = parseAmerican(current(ml.away).odds) ?? parseAmerican(obj(o.awayTeamOdds).moneyLine)
  const draw = parseAmerican(current(ml.draw).odds) ?? parseAmerican(obj(o.drawOdds).moneyLine)

  const ps = obj(o.pointSpread)
  const homeSpread = parseLine(current(ps.home).line) ?? num(o.spread)
  const spread =
    homeSpread === null ? null : { home: homeSpread, homeOdds: parseAmerican(current(ps.home).odds), awayOdds: parseAmerican(current(ps.away).odds) }

  const tot = obj(o.total)
  const totalLine = parseLine(current(tot.over).line) ?? num(o.overUnder)
  const total =
    totalLine === null || totalLine <= 0
      ? null
      : { line: totalLine, overOdds: parseAmerican(current(tot.over).odds), underOdds: parseAmerican(current(tot.under).odds) }

  if (home === null && away === null && !spread && !total) return null
  return { provider: str(obj(o.provider).name) || "ESPN", ml: { home, away, draw }, spread, total, books: 1, at }
}

const STATES = new Set(["pre", "in", "post"])

/** A scoreboard answer as games. Events without two teams are skipped. */
export const parseScoreboard = (body: unknown, league: SportsLeague, at: Date): Game[] => {
  const events = Array.isArray(obj(body).events) ? (obj(body).events as unknown[]) : []
  const out: Game[] = []
  for (const e of events) {
    const ev = obj(e)
    const comp = obj((Array.isArray(ev.competitions) ? ev.competitions : [])[0])
    const competitors = Array.isArray(comp.competitors) ? (comp.competitors as unknown[]).map(obj) : []
    const home = competitors.find((c) => c.homeAway === "home")
    const away = competitors.find((c) => c.homeAway === "away")
    const start = new Date(str(comp.date) || str(ev.date))
    if (!home || !away || Number.isNaN(start.getTime())) continue
    const type = obj(obj(comp.status ?? ev.status).type)
    const state = STATES.has(str(type.state)) ? (str(type.state) as GameState) : "pre"
    out.push({
      id: str(ev.id),
      league,
      start,
      state,
      detail: str(type.detail ?? type.description),
      home: parseTeam(home.team),
      away: parseTeam(away.team),
      neutral: comp.neutralSite === true,
      score: { home: num(home.score), away: num(away.score) },
      line: parseEspnOdds(comp.odds, at),
    })
  }
  return out
}

// ── The feed ────────────────────────────────────────────────────────────────────────────────

const MIN = 60_000
/** Requests per tick at most (ticks are 5 s apart). */
const PER_TICK = 2

export class EspnFeed {
  readonly status = new FeedStatus()
  private readonly schedule = new Schedule()
  /** `${league}:${day}` → games and when they were read. */
  private readonly boards = new Map<string, { at: Date; games: Game[] }>()
  private wanted = new Map<SportsLeague, Set<string>>()
  /** Bumped whenever a board changes, so matches can be cached against it. */
  version = 0

  constructor(
    private readonly request: Fetch,
    private readonly log: Logger,
  ) {}

  /** The league's New York dates the universe has games on. */
  want(wanted: Map<SportsLeague, Set<string>>) {
    this.wanted = wanted
    for (const key of [...this.boards.keys()]) {
      const [league, day] = key.split(":") as [SportsLeague, string]
      if (!wanted.get(league)?.has(day)) {
        this.boards.delete(key)
        this.schedule.forget(key)
      }
    }
    if (!wanted.size) this.status.detail("no games wanted")
  }

  games(league: SportsLeague): Game[] {
    const out: Game[] = []
    for (const [key, board] of this.boards) if (key.startsWith(`${league}:`)) out.push(...board.games)
    return out
  }

  boardAge(league: SportsLeague, day: string, now: Date): number | null {
    const b = this.boards.get(`${league}:${day}`)
    return b ? now.getTime() - b.at.getTime() : null
  }

  /** How often a board is read: every minute around a start, 5 minutes today and tomorrow, 30 later. */
  private interval(key: string, day: string, now: Date) {
    const today = marketDay(now)
    const games = this.boards.get(key)?.games ?? []
    const soon = games.some((g) => g.state === "in" || (g.state === "pre" && g.start.getTime() - now.getTime() < 60 * MIN))
    if (soon) return MIN
    const tomorrow = marketDay(new Date(now.getTime() + 86_400_000))
    return day === today || day === tomorrow ? 5 * MIN : 30 * MIN
  }

  async tick(now: Date) {
    const t = now.getTime()
    const due: { key: string; league: SportsLeague; day: string }[] = []
    for (const [league, days] of this.wanted) for (const day of days) if (this.schedule.due(`${league}:${day}`, t)) due.push({ key: `${league}:${day}`, league, day })
    due.sort((a, b) => this.schedule.overdue(b.key, t) - this.schedule.overdue(a.key, t))
    for (const job of due.slice(0, PER_TICK)) {
      try {
        await this.schedule.run(job.key, t, this.interval(job.key, job.day, now), () => this.fetchBoard(job.league, job.day, now))
        this.status.ok(now, `${this.boards.size} boards`)
      } catch (error) {
        this.status.fail(error)
        this.log.warn("espn scoreboard failed", { league: job.league, day: job.day, error })
      }
    }
  }

  private async fetchBoard(league: SportsLeague, day: string, now: Date) {
    const games: Game[] = []
    for (const q of ESPN_LEAGUES[league].queries) {
      const { text } = await this.request(espnUrl(league, day, q), { timeoutMs: 15_000 })
      games.push(...parseScoreboard(parseJson(text, "ESPN scoreboard"), league, now))
    }
    const seen = new Set<string>()
    this.boards.set(
      `${league}:${day}`,
      { at: now, games: games.filter((g) => (seen.has(g.id) ? false : (seen.add(g.id), true))) },
    )
    this.version++
  }

  /** Loads a board directly (tests, and the live check). */
  load(league: SportsLeague, day: string, games: Game[], at: Date) {
    this.boards.set(`${league}:${day}`, { at, games })
    this.version++
  }
}
