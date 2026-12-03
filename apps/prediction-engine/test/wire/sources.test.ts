import { readFileSync } from "node:fs"
import { join } from "node:path"
import { silentLogger } from "@mb/engine-kit/log"
import { DEFAULT_SETTINGS } from "@mb/prediction-core/settings"
import type { WireFetch } from "@mb/wire/fetch"
import { parseFeed } from "@mb/wire/kinds/rss"
import { MetricWatcher } from "@mb/wire/metrics"
import { describe, expect, it } from "vitest"
import { buildCatalog } from "../../src/wire/catalog"
import { EntityIndex } from "../../src/wire/entities"
import { impliedProbability } from "../../src/wire/sources/common"
import { aaaItems, parseAaa } from "../../src/wire/sources/economy"
import { netflixItems, parseNetflixTop10, parseRtPage, rtItems, rtSlug } from "../../src/wire/sources/entertainment"
import { launchItems } from "../../src/wire/sources/launches"
import { kalshiMarkets, KALSHI_SERIES, polymarketMarkets } from "../../src/wire/sources/odds"
import { scotusItems, termOf } from "../../src/wire/sources/politics"
import { espnNewsItems, moneylineProbabilities, rotowireNews, scoreboardItems } from "../../src/wire/sources/sports"
import { forecastItems, nwsAlertItems } from "../../src/wire/sources/weather"
import type { SourceContext } from "../../src/wire/types"
import { MARKETS } from "./markets"

const DIR = join(__dirname, "..", "fixtures", "wire")
const text = (name: string) => readFileSync(join(DIR, name), "utf8")
const json = (name: string) => JSON.parse(text(name))

const NOW = new Date("2026-12-03T08:00:00Z")
const index = new EntityIndex()
index.setMarkets(MARKETS)

const ctx = (now = NOW) =>
  ({
    fetch: {} as unknown as WireFetch,
    log: silentLogger,
    env: {},
    symbols: () => ({ universe: index.all(), held: [], focus: [] }),
    now: () => now,
    settings: () => DEFAULT_SETTINGS.wire,
  }) satisfies SourceContext

describe("sports sources", () => {
  it("maps ESPN news, finding entities in the headline and in ESPN's own team and athlete tags", () => {
    const items = espnNewsItems(json("espn-news-nfl.json"), "nfl", index, ctx())
    expect(items).toHaveLength(6)
    expect(items[0]).toMatchObject({ sourceId: "espn:50670317", title: "Chargers QB Justin Herbert returns to practice on limited basis", symbols: ["team:nfl:lac"], meta: { league: "nfl", tags: "Los Angeles Chargers, Justin Herbert" } })
    expect(items[0].publishedAt?.toISOString()).toBe("2026-12-03T02:27:46.000Z")
    // "Kansas City Chiefs" is only in ESPN's tags, not the headline.
    expect(items[2].symbols).toEqual(["team:nfl:kc"])
    // An article about no tracked entity leaves tagging to the lexicon (which will drop it).
    expect(items[1].symbols).toBeUndefined()
  })

  it("reports a game's start and its final once, after a baseline poll, tagged with its teams", () => {
    const nba = json("espn-scoreboard-nba.json")
    const states = new Map<string, string>()
    const watcher = new MetricWatcher()
    const pre = structuredClone(nba)
    for (const e of pre.events) e.status.type.state = "pre"
    expect(scoreboardItems(pre, "nba", states, watcher, ctx(), index)).toEqual([])
    const live = structuredClone(nba)
    for (const e of live.events) e.status.type.state = "in"
    const started = scoreboardItems(live, "nba", states, watcher, ctx(), index)
    expect(started.map((i) => i.title)).toEqual(["Started: Memphis Grizzlies at Detroit Pistons", "Started: Denver Nuggets at Philadelphia 76ers", "Started: Charlotte Hornets at Boston Celtics"])
    expect(started[0].meta).toEqual({ league: "nba", game_id: "401910076", game_state: "in" })
    const finals = scoreboardItems(nba, "nba", states, watcher, ctx(), index)
    expect(finals.map((i) => [i.title, i.category])).toEqual([
      ["Final: Memphis Grizzlies 89, Detroit Pistons 97", "game_result"],
      ["Final: Denver Nuggets 103, Philadelphia 76ers 119", "game_result"],
      ["Final: Charlotte Hornets 99, Boston Celtics 105", "game_result"],
    ])
    expect(scoreboardItems(nba, "nba", states, watcher, ctx(), index)).toEqual([])
  })

  it("turns a 5-point move in the de-vigged moneyline before a game into a line move", () => {
    const nfl = json("espn-scoreboard-nfl.json")
    const p = moneylineProbabilities(nfl.events[0])!
    expect(p.provider).toBe("Draft Kings")
    expect(p.home + p.away).toBeCloseTo(1, 10)
    expect(p.away).toBeGreaterThan(p.home)
    const states = new Map<string, string>()
    const watcher = new MetricWatcher()
    expect(scoreboardItems(nfl, "nfl", states, watcher, ctx(), index)).toEqual([])
    const moved = structuredClone(nfl)
    moved.events[0].competitions[0].odds[0].moneyline.away.close.odds = "-200"
    moved.events[0].competitions[0].odds[0].moneyline.home.close.odds = "+170"
    const items = scoreboardItems(moved, "nfl", states, watcher, ctx(new Date(NOW.getTime() + 600_000)), index)
    expect(items.map((i) => [i.title, i.symbols, i.category])).toEqual([
      ["Line move: Los Angeles Rams 48% → 36% to beat Kansas City Chiefs (Draft Kings moneyline via ESPN)", ["team:nfl:lar"], "line_move"],
      ["Line move: Kansas City Chiefs 52% → 64% to beat Los Angeles Rams (Draft Kings moneyline via ESPN)", ["team:nfl:kc"], "line_move"],
    ])
  })

  it("reads American odds", () => {
    expect(impliedProbability("+100")).toBeCloseTo(0.5)
    expect(impliedProbability("-200")).toBeCloseTo(2 / 3)
    expect(impliedProbability("+300")).toBeCloseTo(0.25)
    expect(impliedProbability("EVEN")).toBeNull()
    expect(impliedProbability(null)).toBeNull()
  })

  it("drops RotoWire's boilerplate from its player news", () => {
    const items = rotowireNews(parseFeed(text("rotowire-nfl.xml")))
    expect(items[0]).toMatchObject({ sourceId: "nfl651085", title: "RJ Harvey: Logs full practice Wednesday", summary: "Harvey (knee) practiced fully Wednesday." })
    expect(items.every((i) => !/Visit RotoWire/.test(i.summary ?? ""))).toBe(true)
  })
})

describe("politics, economy and weather sources", () => {
  it("reads the Supreme Court's slip opinions of the current term", () => {
    expect(termOf(new Date("2026-12-02T00:00:00Z"))).toBe("26")
    expect(termOf(new Date("2027-06-30T00:00:00Z"))).toBe("26")
    expect(termOf(new Date("2027-10-05T00:00:00Z"))).toBe("27")
    const items = scotusItems(text("scotus-slipopinion-26.html"))
    expect(items.map((i) => i.title)).toEqual(["Supreme Court opinion: Mullin v. Friends of the Ruidosa Church (26A560), per curiam", "Supreme Court opinion: FCC v. Brown (26A476), per curiam"])
    expect(items[0]).toMatchObject({ sourceId: "scotus:26A560", url: "https://www.supremecourt.gov/opinions/26pdf/610us1r02_g3bi.pdf", category: "legal_ruling", marketWide: true, meta: { docket: "26A560", date: "11/09/26", author: "PC" } })
    expect(items[0].summary).toMatch(/^The Government is entitled to a stay/)
  })

  it("reads AAA's national averages into one item a day", () => {
    const p = parseAaa(text("aaa-national.html"))
    expect(p.asOf).toBe("12/2/26")
    expect(p.rows["Current Avg"]).toEqual([3.4961, 4.0363, 4.4244, 5.5961, 2.5712])
    const [item] = aaaItems(p)
    expect(item.title).toBe("AAA national average gas price $3.496 (yesterday $3.489, week ago $3.587, month ago $4.169); diesel $5.596")
    expect(item).toMatchObject({ sourceId: "aaa:12/2/26", category: "macro_release", meta: { regular: 3.4961, diesel: 5.5961, regular_change: 0.0072 } })
    expect(aaaItems({ asOf: null, rows: {} })).toEqual([])
  })

  it("tags NWS alerts with the settlement city, severity from NWS's rating", () => {
    const [item] = nwsAlertItems(json("nws-alerts-den.json"), { code: "den", names: ["Denver"] })
    expect(item).toMatchObject({
      title: "Denver: Winter Weather Advisory issued December 2 at 8:39PM MST until December 3 at 12:00PM MST by NWS Denver CO",
      symbols: ["city:den"],
      category: "weather_alert",
      tier: 1,
      baseSeverity: 55,
      meta: { event: "Winter Weather Advisory", severity: "Moderate" },
    })
    expect(item.publishedAt?.toISOString()).toBe("2026-12-03T03:39:00.000Z")
    const cancelled = json("nws-alerts-den.json")
    cancelled.features[0].properties.messageType = "Cancel"
    expect(nwsAlertItems(cancelled, { code: "den", names: ["Denver"] })).toEqual([])
  })

  it("reports a forecast high moving 2°F, once", () => {
    const w = new MetricWatcher()
    const r = (value_f: number) => [{ city: "city:den", day: "2026-12-04", kind: "high" as const, value_f, source: "NWS" }]
    expect(forecastItems(r(49), w, NOW)).toEqual([])
    expect(forecastItems(r(50), w, new Date(NOW.getTime() + 3_600_000))).toEqual([])
    const items = forecastItems(r(52), w, new Date(NOW.getTime() + 7_200_000))
    expect(items.map((i) => [i.title, i.symbols, i.category])).toEqual([["Denver forecast high for 2026-12-04 now 52°F, was 49°F (NWS)", ["city:den"], "forecast_change"]])
  })
})

describe("entertainment, launch and odds sources", () => {
  it("finds a film's Rotten Tomatoes page by slug and reads its Tomatometer", () => {
    expect(rtSlug("Dune: Part Three")).toBe("dune_part_three")
    expect(rtSlug("ZERO A.D.: The Birth of Christ")).toBe("zero_ad_the_birth_of_christ")
    expect(rtSlug("Spider-Man: Beyond the Spider-Verse")).toBe("spider_man_beyond_the_spider_verse")
    const s = parseRtPage(text("rt-violent-night-2.html"))
    expect(s).toEqual({ name: "Violent Night 2", score: 50, reviews: 14 })
    expect(parseRtPage("<html></html>")).toEqual({ name: null, score: null, reviews: null })
  })

  it("reports a Tomatometer's first score and its moves of 3 points", () => {
    const w = new MetricWatcher()
    const film = { key: "topic:violent-night-2", label: "Violent Night 2", url: "https://www.rottentomatoes.com/m/violent_night_2" }
    expect(rtItems(film, { name: null, score: null, reviews: 0 }, w, NOW)).toEqual([])
    const first = rtItems(film, { name: "Violent Night 2", score: 50, reviews: 14 }, w, new Date(NOW.getTime() + 300_000))
    expect(first.map((i) => [i.title, i.symbols])).toEqual([["Rotten Tomatoes: Violent Night 2 gets its first Tomatometer score, 50% (14 reviews)", ["topic:violent-night-2"]]])
  })

  it("reads Netflix's weekly Top 10 into one item per list, tagged with the films the markets name", () => {
    const rows = parseNetflixTop10(text("netflix-top10-global.tsv"))
    expect(new Set(rows.map((r) => r.week))).toEqual(new Set(["2026-11-29"]))
    const items = netflixItems(rows, index, ctx())
    expect(items.map((i) => i.meta?.list)).toEqual(["Films (English)", "Films (Non-English)", "TV (English)", "TV (Non-English)"])
    expect(items[0].title).toBe("Netflix global Top 10, week of 2026-11-29, Films (English): 1. Steps (20.5M views), 2. Guarding Stars (17.7M views), 3. The Mosquito Bowl (13.7M views)")
    expect(items[0].symbols).toEqual(["topic:the-mosquito-bowl"])
  })

  it("turns Launch Library's list into results and launches within two days", () => {
    const items = launchItems(json("ll2-upcoming.json"), NOW)
    expect(items.map((i) => [i.title, i.kind ?? "news"])).toEqual([
      ["ExPace launch launch successful: Kuaizhou 11 | DEAR-6 & DEAR-11", "news"],
      ["Scheduled: SpaceX launch Falcon 9 Block 5 | CHORUS at 2026-12-04T12:55:00Z", "calendar"],
      ["Scheduled: SpaceX launch Falcon 9 Block 5 | NROL-132 at 2026-12-04T20:02:00Z", "calendar"],
    ])
  })

  it("selects liquid political markets from Polymarket and Kalshi's nomination ladders", () => {
    const pm = polymarketMarkets(json("polymarket-politics.json"), NOW)
    // Israel's markets are past their end date; Musk's tweet counts aren't politics.
    expect(pm.map((m) => m.question)).toEqual([
      "Will Marine Le Pen win the 2027 French presidential election?",
      "Will Jordan Bardella win the 2027 French presidential election?",
      "Will Éric Zemmour win the 2027 French presidential election?",
      "Will Édouard Philippe win the 2027 French presidential election?",
      "Will David Lisnard win the 2027 French presidential election?",
    ])
    const series = KALSHI_SERIES.find((s) => s.series === "KXPRESNOMD")!
    const k = kalshiMarkets(json("kalshi-presnomd.json").markets, series)
    expect(k.length).toBeGreaterThan(3)
    expect(k.every((m) => m.venue === "Kalshi" && m.group.startsWith("kalshi:KXPRESNOMD"))).toBe(true)
  })
})

describe("the catalog", () => {
  const catalog = buildCatalog({ index })

  it("has about sixty unique sources, no SEC feed, and only the shared macro actuals need a key", () => {
    const ids = catalog.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.length).toBeGreaterThanOrEqual(60)
    expect(ids.filter((id) => id.startsWith("gov:sec"))).toEqual([])
    expect(catalog.filter((s) => s.key_env).map((s) => [s.id, s.key_env])).toEqual([["macro_actuals", "BLS_API_KEY"]])
    expect(catalog.every((s) => s.default_enabled)).toBe(true)
  })

  it("adds the forecast source only when the weather model's readings are wired in", () => {
    expect(catalog.some((s) => s.id === "nws:forecasts")).toBe(false)
    expect(buildCatalog({ index, forecasts: () => [] }).some((s) => s.id === "nws:forecasts")).toBe(true)
  })

  it("asks Google News for a held entity by its name", () => {
    const gnews = catalog.find((s) => s.id === "persymbol:gnews")!
    expect(gnews.urlFor!("team:nfl:kc")).toBe("https://news.google.com/rss/search?q=%22Kansas%20City%20Chiefs%22+when:1h&hl=en-US&gl=US&ceid=US:en")
    expect(gnews.urlFor!("person:not-tracked")).toBe("https://news.google.com/rss/search?q=%22not%20tracked%22+when:1h&hl=en-US&gl=US&ceid=US:en")
  })
})
