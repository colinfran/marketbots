import { silentLogger } from "@mb/engine-kit/log"
import { describe, expect, it } from "vitest"
import { EspnFeed, espnUrl, parseAmerican, parseEspnOdds, parseLine, parseScoreboard } from "../../src/feeds/espn"
import { fakeFetch, fixture, fixtureText } from "../models/helpers"

const AT = new Date("2026-12-03T08:00:00Z")

describe("ESPN scoreboards", () => {
  it("parses an NFL game with DraftKings' moneyline, spread and total", () => {
    const [g] = parseScoreboard(fixture("espn-nfl-20261203.json"), "nfl", AT)
    expect(g).toMatchObject({ id: "401873096", league: "nfl", state: "pre", neutral: false })
    expect(g!.start.toISOString()).toBe("2026-12-04T01:15:00.000Z")
    expect(g!.home).toMatchObject({ abbr: "LAR", name: "Los Angeles Rams", location: "Los Angeles", nickname: "Rams" })
    expect(g!.away).toMatchObject({ abbr: "KC", name: "Kansas City Chiefs" })
    expect(g!.line).toMatchObject({
      provider: "Draft Kings",
      ml: { home: 102, away: -120, draw: null },
      spread: { home: 1.5, homeOdds: -111, awayOdds: -108 },
      total: { line: 42.5, overOdds: -118, underOdds: -102 },
      books: 1,
    })
  })

  it("reads soccer's three-way moneyline and leaves lineless leagues without a line", () => {
    const ucl = parseScoreboard(fixture("espn-ucl-20261209.json"), "ucl", AT)
    const betis = ucl.find((g) => g.home.name === "Real Betis")!
    expect(betis.away.name).toBe("Como")
    expect(betis.line?.ml).toEqual({ home: 165, away: 140, draw: 275 })
    expect(betis.line?.total?.line).toBe(3.5)
    const nba = parseScoreboard(fixture("espn-nba-20261206.json"), "nba", AT)
    expect(nba).toHaveLength(3)
    expect(nba.every((g) => g.line === null)).toBe(true)
    expect(nba.find((g) => g.home.abbr === "MIN")?.away).toMatchObject({ name: "LA Clippers", location: "LA" })
  })

  it("parses odds and lines in ESPN's spellings", () => {
    expect(parseAmerican("+102")).toBe(102)
    expect(parseAmerican("-120")).toBe(-120)
    expect(parseAmerican("EVEN")).toBe(100)
    expect(parseAmerican("50")).toBeNull()
    expect(parseAmerican(undefined)).toBeNull()
    expect(parseLine("o42.5")).toBe(42.5)
    expect(parseLine("u3.5")).toBe(3.5)
    expect(parseLine("+1.5")).toBe(1.5)
    expect(parseLine("PK")).toBe(0)
    expect(parseEspnOdds([null], AT)).toBeNull()
    expect(parseEspnOdds([{ homeTeamOdds: { moneyLine: -150 }, awayTeamOdds: { moneyLine: 130 }, overUnder: 44 }], AT)).toMatchObject({
      ml: { home: -150, away: 130 },
      total: { line: 44 },
    })
    expect(parseScoreboard({ events: [{ id: "x", competitions: [{ competitors: [] }] }] }, "nfl", AT)).toEqual([])
  })

  it("reads each wanted league and date once per interval, both college football divisions, and reports failures", async () => {
    const { request, calls } = fakeFetch([
      [/football\/nfl/, fixtureText("espn-nfl-20261203.json")],
      [/college-football/, fixtureText("espn-ncaaf-20261204.json")],
      [/hockey\/nhl/, new Error("ESPN down")],
    ])
    const feed = new EspnFeed(request, silentLogger)
    feed.want(new Map([["nfl", new Set(["2026-12-03"])], ["ncaaf", new Set(["2026-12-04"])]]))
    await feed.tick(AT)
    expect(calls.map((c) => c.url)).toEqual([
      espnUrl("nfl", "2026-12-03"),
      espnUrl("ncaaf", "2026-12-04", "&groups=80&limit=300"),
      espnUrl("ncaaf", "2026-12-04", "&groups=81&limit=300"),
    ])
    expect(feed.games("nfl")).toHaveLength(1)
    expect(feed.games("ncaaf")).toHaveLength(2) // the same games in both answers are kept once
    await feed.tick(new Date(AT.getTime() + 60_000))
    expect(calls).toHaveLength(3) // not due again yet
    expect(feed.status.health().state).toBe("ok")

    feed.want(new Map([["nhl", new Set(["2026-12-09"])]]))
    expect(feed.games("nfl")).toEqual([]) // boards no longer wanted are dropped
    for (let i = 0; i < 3; i++) await feed.tick(new Date(AT.getTime() + i * 3_600_000))
    expect(feed.status.health()).toMatchObject({ state: "down", last_error: "ESPN down" })
  })
})
