import { crossingId, crossingMeta, MetricWatcher } from "@mb/wire/metrics"
import { PollingSource } from "@mb/wire/poller"
import type { EntityIndex } from "../entities"
import type { RawItem, SourceContext, SourceSpec } from "../types"
import { impliedProbability, settleAll, trackedWith } from "./common"

/**
 * Sports news and game state:
 *
 *   espn:<league>     ESPN's league news JSON (unofficial, keyless): headlines with the teams and
 *                     athletes ESPN tags them with, which the index turns into entities
 *   espn:scoreboards  ESPN's scoreboards for the leagues with tracked teams: an item when a game
 *                     starts (`meta.game_state: "in"`, which wakes the agent for a held team) and
 *                     when it ends (game_result), and a `line_move` when DraftKings' moneyline (as
 *                     ESPN shows it) moves 5 points of win probability within 6 hours before a game
 *   rotowire:<sport>  RotoWire's player news RSS (injuries, practice reports, lineups)
 *
 * ESPN answers with 403 to some User-Agents (Akamai); the engine's own descriptive one is accepted
 * (checked from the server 2026-12-02).
 */

const ESPN = "https://site.api.espn.com/apis/site/v2/sports"

/** The tracked entities a text names (at most four: a round-up names everyone). */
export const entitiesIn = (text: string, index: EntityIndex | null, ctx: Pick<SourceContext, "symbols">): string[] => {
  if (!index) return []
  const s = ctx.symbols()
  const tracked = new Set([...s.universe, ...s.held, ...s.focus])
  return index
    .find(text)
    .filter((e) => tracked.has(e))
    .slice(0, 4)
}

// ── League news ─────────────────────────────────────────────────────────────

/** id, ESPN path, poll interval (s). NASCAR's news list was empty on 2026-12-02 and is left out. */
export const ESPN_NEWS: [string, string, number][] = [
  ["nfl", "football/nfl", 180],
  ["cfb", "football/college-football", 300],
  ["nba", "basketball/nba", 180],
  ["mcbb", "basketball/mens-college-basketball", 300],
  ["wcbb", "basketball/womens-college-basketball", 600],
  ["nhl", "hockey/nhl", 300],
  ["mlb", "baseball/mlb", 600],
  ["mls", "soccer/usa.1", 600],
  ["epl", "soccer/eng.1", 300],
  ["laliga", "soccer/esp.1", 600],
  ["ucl", "soccer/uefa.champions", 600],
  ["ligamx", "soccer/mex.1", 900],
  ["ufc", "mma/ufc", 600],
  ["pga", "golf/pga", 600],
  ["atp", "tennis/atp", 900],
  ["wta", "tennis/wta", 900],
  ["f1", "racing/f1", 900],
]

type EspnArticle = {
  id: number | string
  type?: string
  headline?: string
  description?: string
  published?: string
  links?: { web?: { href?: string } }
  categories?: { type?: string; description?: string }[]
}

/** ESPN news articles → items; videos ("Media") are left out. The teams and athletes ESPN tags an article with help find its entities. */
export const espnNewsItems = (body: unknown, league: string, index: EntityIndex | null, ctx: Pick<SourceContext, "symbols">): RawItem[] =>
  ((body as { articles?: EspnArticle[] }).articles ?? [])
    .filter((a) => a.headline && a.type !== "Media")
    .map((a) => {
      const tags = (a.categories ?? []).filter((c) => (c.type === "team" || c.type === "athlete") && c.description).map((c) => c.description!)
      const symbols = entitiesIn([a.headline, ...tags].join(" | "), index, ctx)
      const published = a.published ? new Date(a.published) : null
      return {
        sourceId: `espn:${a.id}`,
        title: a.headline!,
        summary: a.description ?? null,
        url: a.links?.web?.href ?? null,
        publishedAt: published && Number.isFinite(published.getTime()) ? published : null,
        ...(symbols.length ? { symbols } : {}),
        meta: { league, tags: tags.slice(0, 6).join(", ") || null },
      }
    })

export const espnNewsSpecs = (index: EntityIndex | null): SourceSpec[] =>
  ESPN_NEWS.map(([id, path, interval_s]) => ({
    id: `espn:${id}`,
    kind: "json",
    url: `${ESPN}/${path}/news`,
    interval_s,
    tier: 2,
    default_enabled: true,
    note: "ESPN league news (unofficial JSON, keyless)",
    map: (body: unknown, ctx: SourceContext) => espnNewsItems(body, id, index, ctx),
  }))

// ── Scoreboards ─────────────────────────────────────────────────────────────

/** ESPN scoreboards and the entity prefix of their teams: a league is polled only while one of its teams is tracked. */
export const ESPN_SCOREBOARDS: { league: string; path: string; prefix: string }[] = [
  { league: "nfl", path: "football/nfl", prefix: "team:nfl:" },
  { league: "nba", path: "basketball/nba", prefix: "team:nba:" },
  { league: "nhl", path: "hockey/nhl", prefix: "team:nhl:" },
  { league: "mlb", path: "baseball/mlb", prefix: "team:mlb:" },
  { league: "wnba", path: "basketball/wnba", prefix: "team:wnba:" },
  { league: "mls", path: "soccer/usa.1", prefix: "team:mls:" },
  { league: "cfb", path: "football/college-football", prefix: "team:ncaa:" },
  { league: "mcbb", path: "basketball/mens-college-basketball", prefix: "team:ncaa:" },
  { league: "wcbb", path: "basketball/womens-college-basketball", prefix: "team:ncaa:" },
  { league: "epl", path: "soccer/eng.1", prefix: "team:soccer:" },
  { league: "laliga", path: "soccer/esp.1", prefix: "team:soccer:" },
  { league: "seriea", path: "soccer/ita.1", prefix: "team:soccer:" },
  { league: "bundesliga", path: "soccer/ger.1", prefix: "team:soccer:" },
  { league: "ligue1", path: "soccer/fra.1", prefix: "team:soccer:" },
  { league: "ucl", path: "soccer/uefa.champions", prefix: "team:soccer:" },
  { league: "ligamx", path: "soccer/mex.1", prefix: "team:soccer:" },
]

type Competitor = { homeAway: "home" | "away"; score?: string; team?: { displayName?: string; abbreviation?: string } }
type EspnEvent = {
  id: string
  date: string
  name: string
  status?: { type?: { state?: string; completed?: boolean; detail?: string } }
  competitions?: { competitors?: Competitor[]; odds?: { provider?: { name?: string }; moneyline?: Record<"home" | "away", { close?: { odds?: string }; open?: { odds?: string } } | undefined> | null }[] }[]
}

/** The book's win probabilities without its margin, from the current moneyline, or null. */
export const moneylineProbabilities = (e: EspnEvent): { home: number; away: number; provider: string } | null => {
  const odds = e.competitions?.[0]?.odds?.[0]
  const ml = odds?.moneyline
  const home = impliedProbability(ml?.home?.close?.odds ?? ml?.home?.open?.odds)
  const away = impliedProbability(ml?.away?.close?.odds ?? ml?.away?.open?.odds)
  if (home === null || away === null) return null
  const total = home + away
  return { home: home / total, away: away / total, provider: odds?.provider?.name ?? "the book" }
}

const LINE_RULE = { id: "line", kind: "change" as const, windowMin: 360, points: 5 }

/**
 * One scoreboard poll → items, against the states seen before (`states`, event id → "pre" | "in" |
 * "post"). An event seen for the first time is only a baseline, so a restart reports nothing old.
 */
export const scoreboardItems = (
  body: unknown,
  league: string,
  states: Map<string, string>,
  watcher: MetricWatcher,
  ctx: Pick<SourceContext, "symbols" | "now">,
  index: EntityIndex | null,
): RawItem[] => {
  const items: RawItem[] = []
  const now = ctx.now()
  for (const e of (body as { events?: EspnEvent[] }).events ?? []) {
    const state = e.status?.type?.state ?? "pre"
    const before = states.get(e.id)
    states.set(e.id, state)
    const teams = e.competitions?.[0]?.competitors ?? []
    const home = teams.find((t) => t.homeAway === "home")
    const away = teams.find((t) => t.homeAway === "away")
    const symbols = entitiesIn(e.name, index, ctx)
    const base = { url: `https://www.espn.com/${league === "cfb" ? "college-football" : league}/game/_/gameId/${e.id}`, ...(symbols.length ? { symbols } : {}) }
    if (before && before !== state && state === "in") {
      items.push({ ...base, sourceId: `espn:${e.id}:in`, title: `Started: ${e.name}`, category: "general", baseSeverity: 45, publishedAt: now, meta: { league, game_id: e.id, game_state: "in" } })
    }
    if (before && before !== state && state === "post" && home && away) {
      const line = `${away.team?.displayName ?? "Away"} ${away.score ?? "?"}, ${home.team?.displayName ?? "Home"} ${home.score ?? "?"}`
      items.push({ ...base, sourceId: `espn:${e.id}:post`, title: `Final: ${line}`, summary: e.status?.type?.detail ?? null, category: "game_result", publishedAt: now, meta: { league, game_id: e.id, game_state: "post" } })
    }
    if (state !== "pre" || !home || !away) continue
    const p = moneylineProbabilities(e)
    if (!p) continue
    for (const [side, other, prob] of [
      [home, away, p.home],
      [away, home, p.away],
    ] as const) {
      const team = side.team?.displayName ?? side.team?.abbreviation ?? "?"
      for (const c of watcher.observe(`espn:${e.id}:${team}`, prob * 100, now.getTime(), [LINE_RULE])) {
        const teamSymbols = entitiesIn(team, index, ctx)
        items.push({
          ...base,
          ...(teamSymbols.length ? { symbols: teamSymbols } : {}),
          sourceId: crossingId(c),
          title: `Line move: ${team} ${Math.round(c.ref!)}% → ${Math.round(c.value)}% to beat ${other.team?.displayName ?? "?"} (${p.provider} moneyline via ESPN)`,
          category: "line_move",
          publishedAt: now,
          meta: { ...crossingMeta(c), league, game_id: e.id },
        })
      }
    }
  }
  return items
}

export const espnScoreboardsSpec = (index: EntityIndex | null): SourceSpec => ({
  id: "espn:scoreboards",
  kind: "custom",
  url: `${ESPN}/<sport>/<league>/scoreboard`,
  interval_s: 180,
  tier: 1,
  default_enabled: true,
  note: `ESPN scoreboards (${ESPN_SCOREBOARDS.map((s) => s.league).join(", ")}) for leagues with tracked teams: game starts and finals, moneyline moves of 5+ points`,
  create: (spec, ctx) => {
    const states = new Map<string, string>()
    const watcher = new MetricWatcher({ historyMs: 8 * 3_600_000 })
    return new PollingSource(spec, ctx, async () => {
      const leagues = ESPN_SCOREBOARDS.filter((s) => trackedWith(ctx, s.prefix).length > 0)
      if (!leagues.length) return []
      const lists = await settleAll(leagues.map((s) => async () => scoreboardItems(await ctx.fetch.json(`${ESPN}/${s.path}/scoreboard`, { conditional: false }), s.league, states, watcher, ctx, index)))
      if (states.size > 5_000) for (const id of [...states.keys()].slice(0, states.size - 5_000)) states.delete(id)
      return lists.flatMap((l) => l ?? [])
    })
  },
})

// ── RotoWire ────────────────────────────────────────────────────────────────

/** RotoWire's player news: the boilerplate line at the end of each summary dropped. */
export const rotowireNews = (items: RawItem[]): RawItem[] => items.map((i) => ({ ...i, summary: i.summary ? i.summary.replace(/\s*Visit RotoWire\.com for more analysis on this update\.?\s*$/i, "").trim() || null : null }))

/** RotoWire sports (checked 2026-12-02; each feed carries the latest ~10 updates). */
export const ROTOWIRE: [string, string, number][] = [
  ["nfl", "NFL", 120],
  ["nba", "NBA", 120],
  ["nhl", "NHL", 300],
  ["mlb", "MLB", 600],
  ["soccer", "SOCCER", 600],
  ["cfb", "CFB", 300],
  ["cbb", "CBB", 300],
]

export const rotowireSpecs = (): SourceSpec[] =>
  ROTOWIRE.map(([id, sport, interval_s]) => ({
    id: `rotowire:${id}`,
    kind: "rss",
    url: `https://www.rotowire.com/rss/news.php?sport=${sport}`,
    interval_s,
    tier: 2,
    default_enabled: true,
    note: "RotoWire player news RSS: injuries, practice reports, lineups",
    refine: rotowireNews,
  }))
