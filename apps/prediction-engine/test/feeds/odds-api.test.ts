import { silentLogger } from "@mb/engine-kit/log"
import { americanToProb } from "@mb/prediction-core/models"
import { describe, expect, it } from "vitest"
import { consensusLine, fairAmerican, type KeyValueStore, OddsApiFeed, oddsApiUrl, parseOddsEvents } from "../../src/feeds/odds-api"
import { fakeFetch, fixture, fixtureText } from "../models/helpers"

/**
 * The Odds API needs a key, which these tests never have: the fixtures follow the documented v4
 * response (https://the-odds-api.com/liveapi/guides/v4/), with three books on one game.
 */

const AT = new Date("2026-12-03T08:00:00Z")
const KEY = "test-odds-key-0123456789"

describe("The Odds API: parsing", () => {
  it("averages the books' de-vigged moneylines and takes the median spread and total", () => {
    const [clippers, lakers] = parseOddsEvents(fixture("odds-api-nba.json"), "nba", AT)
    expect(clippers).toMatchObject({ league: "nba", state: "pre", home: { name: "Minnesota Timberwolves" }, away: { name: "Los Angeles Clippers" } })
    const l = clippers!.line!
    expect(l.books).toBe(3)
    expect(l.provider).toBe("3 books (The Odds API)")
    const pHome = americanToProb(l.ml.home!)!
    expect(pHome + americanToProb(l.ml.away!)!).toBeCloseTo(1, 2) // fair odds: no vig left
    expect(pHome).toBeGreaterThan(0.73) // −340 / +270 de-vigged is 0.741
    expect(pHome).toBeLessThan(0.76)
    expect(l.spread?.home).toBe(-7.5)
    expect(l.total?.line).toBe(221.5)
    expect(l.at.toISOString()).toBe("2026-12-03T07:58:11.000Z")
    expect(lakers!.line).toMatchObject({ books: 1, spread: null, total: null })
  })

  it("keeps the draw for soccer, and converts probabilities to fair odds and back", () => {
    const [g] = parseOddsEvents(fixture("odds-api-epl.json"), "epl", AT)
    const { home, away, draw } = g!.line!.ml
    expect(americanToProb(home!)! + americanToProb(away!)! + americanToProb(draw!)!).toBeCloseTo(1, 2)
    expect(fairAmerican(0.5)).toBe(-100)
    expect(fairAmerican(0.25)).toBe(300)
    expect(americanToProb(fairAmerican(0.8))).toBeCloseTo(0.8, 3)
    expect(consensusLine({ home_team: "A", away_team: "B", bookmakers: [] }, AT)).toBeNull()
    expect(parseOddsEvents({ message: "error" }, "nba", AT)).toEqual([])
  })
})

describe("The Odds API: the budget", () => {
  const routes = (remaining = "480") => [[/the-odds-api/, fixtureText("odds-api-nba.json"), { "x-requests-last": "3", "x-requests-remaining": remaining, "x-requests-used": "20" }]] as const

  it("does nothing without a key", async () => {
    const { request, calls } = fakeFetch([])
    const feed = new OddsApiFeed({ request, log: silentLogger, key: null, dailyCredits: () => 16, spreadsAndTotals: () => true })
    feed.want(["nba"])
    await feed.tick(AT)
    expect(calls).toEqual([])
    expect(feed.status.health()).toMatchObject({ state: "disabled", detail: "no ODDS_API_KEY" })
  })

  it("pulls each wanted league once a day within the daily credits, refreshing only on request after 3 hours", async () => {
    const { request, calls } = fakeFetch([...routes()])
    const feed = new OddsApiFeed({ request, log: silentLogger, key: KEY, dailyCredits: () => 7, spreadsAndTotals: () => true })
    feed.want(["nba", "nhl", "ncaab"])
    await feed.tick(AT)
    await feed.tick(AT)
    expect(calls.map((c) => c.url)).toEqual([oddsApiUrl("nba", KEY, "h2h,spreads,totals"), oddsApiUrl("nhl", KEY, "h2h,spreads,totals")])
    expect(feed.spentToday(AT)).toBe(6)
    expect(feed.remaining).toBe(480)
    await feed.tick(AT) // 7 − 6 = 1 credit left: not enough for a 3-credit pull
    expect(calls).toHaveLength(2)
    expect(feed.games("nba", AT)).toHaveLength(2)

    const nextDay = new Date("2026-12-04T08:00:00Z")
    await feed.tick(nextDay)
    expect(calls.at(-1)!.url).toContain("basketball_ncaab") // never pulled: first
    await feed.tick(nextDay)
    await feed.tick(nextDay)
    expect(calls.map((c) => c.url.split("/")[5])).toEqual(["basketball_nba", "icehockey_nhl", "basketball_ncaab", "basketball_nba"]) // then the oldest; then the budget is spent
  })

  it("refreshes a league before a flagged game once its last pull is 3 hours old", async () => {
    const { request, calls } = fakeFetch([...routes()])
    const feed = new OddsApiFeed({ request, log: silentLogger, key: KEY, dailyCredits: () => 16, spreadsAndTotals: () => true })
    feed.want(["nba"])
    await feed.tick(AT)
    feed.requestRefresh("nhl") // not wanted: ignored
    feed.requestRefresh("nba")
    await feed.tick(new Date(AT.getTime() + 60 * 60_000))
    expect(calls).toHaveLength(1)
    await feed.tick(new Date(AT.getTime() + 3 * 60 * 60_000))
    expect(calls).toHaveLength(2)
    await feed.tick(new Date(AT.getTime() + 7 * 60 * 60_000))
    expect(calls).toHaveLength(2) // one refresh per request
  })

  it("only pulls the moneyline when spreads and totals are off, and stops when the month runs out", async () => {
    const { request, calls } = fakeFetch([...routes("2")])
    const feed = new OddsApiFeed({ request, log: silentLogger, key: KEY, dailyCredits: () => 16, spreadsAndTotals: () => false })
    feed.want(["nba", "nhl"])
    await feed.tick(AT)
    expect(calls[0]!.url).toContain("markets=h2h&")
    await feed.tick(AT)
    expect(calls).toHaveLength(2)
    expect(feed.remaining).toBe(2)
  })

  it("never lets the key into its health or logs, and counts a failed pull", async () => {
    const { request } = fakeFetch([[/the-odds-api/, new Error(`GET https://api.the-odds-api.com/v4/sports/basketball_nba/odds?apiKey=${KEY} failed`)]])
    const feed = new OddsApiFeed({ request, log: silentLogger, key: KEY, dailyCredits: () => 16, spreadsAndTotals: () => true })
    feed.want(["nba"])
    await feed.tick(AT)
    const h = feed.status.health()
    expect(h.state).toBe("degraded")
    expect(h.last_error).toContain("[key]")
    expect(h.last_error).not.toContain(KEY)
    expect(feed.spentToday(AT)).toBe(1)
  })

  it("keeps the day's spend and the last pulls across a restart when given a store", async () => {
    const saved = new Map<string, unknown>()
    const store: KeyValueStore = { get: async (k) => structuredClone(saved.get(k) ?? null), set: async (k, v) => void saved.set(k, JSON.parse(JSON.stringify(v))) }
    const first = fakeFetch([...routes()])
    const a = new OddsApiFeed({ request: first.request, log: silentLogger, key: KEY, dailyCredits: () => 16, spreadsAndTotals: () => true, store })
    a.want(["nba"])
    await a.tick(AT)
    expect(first.calls).toHaveLength(1)

    const second = fakeFetch([...routes()])
    const b = new OddsApiFeed({ request: second.request, log: silentLogger, key: KEY, dailyCredits: () => 16, spreadsAndTotals: () => true, store })
    await b.tick(new Date(AT.getTime() + 30_000)) // the engine starts before the first universe
    b.want(["nba"])
    await b.tick(new Date(AT.getTime() + 60_000))
    expect(second.calls).toHaveLength(0) // already pulled today
    expect(b.spentToday(AT)).toBe(3)
    const games = b.games("nba", AT)
    expect(games).toHaveLength(2)
    expect(games[0]!.start).toBeInstanceOf(Date)
    expect(games[0]!.line!.at).toBeInstanceOf(Date)
  })
})
