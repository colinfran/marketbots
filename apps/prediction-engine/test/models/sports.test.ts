import { silentLogger } from "@mb/engine-kit/log"
import { describe, expect, it } from "vitest"
import { EspnFeed, type Game, parseScoreboard, type Team } from "../../src/feeds/espn"
import { OddsApiFeed, parseOddsEvents } from "../../src/feeds/odds-api"
import { labelScore, matchGame, normName, sideOf } from "../../src/models/match"
import { fitPoisson, normalInv, parseEventTicker, parseSportsMarket, parseTeams, soccerMarginProb, soccerTotalProb, SportsModel, viewOf } from "../../src/models/sports"
import { fakeFetch, fixture, market, settingsWith } from "./helpers"

const NOW = new Date("2026-12-03T08:00:00Z")
const team = (name: string, location: string, abbr = "", short = "", nickname = ""): Team => ({ id: abbr, abbr, name, short, location, nickname })

const espnWith = (boards: [Parameters<typeof parseScoreboard>[1], string, string][]) => {
  const feed = new EspnFeed(fakeFetch([]).request, silentLogger)
  for (const [league, day, file] of boards) feed.load(league, day, parseScoreboard(fixture(file), league, NOW), NOW)
  return feed
}

const noOdds = () => new OddsApiFeed({ request: fakeFetch([]).request, log: silentLogger, key: null, dailyCredits: () => 16, spreadsAndTotals: () => true })

describe("team matching", () => {
  it("normalizes names the way both sides write them", () => {
    expect(normName("North Dakota St.")).toBe("north dakota st")
    expect(normName("North Dakota State")).toBe("north dakota st")
    expect(normName("Texas A&M-Corpus Christi")).toBe("texas a and m corpus christi")
    expect(normName("Atlético Madrid")).toBe("atletico madrid")
    expect(normName("LA Clippers")).toBe("los angeles clippers")
    expect(normName("NC State")).toBe("north carolina st")
    expect(normName("Bodø/Glimt")).toBe("bodo glimt")
  })

  it("scores Kalshi's labels against ESPN's names", () => {
    expect(labelScore("Kansas City", team("Kansas City Chiefs", "Kansas City", "KC"))).toBe(3)
    expect(labelScore("Los Angeles C", team("LA Clippers", "LA", "LAC", "Clippers", "Clippers"))).toBe(2)
    expect(labelScore("Los Angeles C", team("Los Angeles Lakers", "Los Angeles", "LAL", "Lakers", "Lakers"))).toBe(0)
    expect(labelScore("Tottenham", team("Tottenham Hotspur", "Tottenham Hotspur", "TOT", "Spurs"))).toBe(2)
    expect(labelScore("North Dakota St.", team("North Dakota State Bison", "North Dakota State", "NDSU"))).toBe(3)
    expect(labelScore("Eindhoven", team("PSV Eindhoven", "PSV Eindhoven", "PSV"))).toBe(1)
    expect(labelScore("Grambling St.", team("Grambling Tigers", "Grambling", "GRAM"))).toBe(1)
    expect(labelScore("Miami (FL)", team("Miami Hurricanes", "Miami", "MIA"))).toBe(1)
    expect(labelScore("Bodoe/Glimt", team("Bodo/Glimt", "Bodo/Glimt"))).toBe(1)
    expect(labelScore("Ohio", team("Ohio Bobcats", "Ohio", "OHIO"))).toBeGreaterThan(labelScore("Ohio", team("Ohio State Buckeyes", "Ohio State", "OSU")))
    expect(labelScore("Utah", team("Utah State Aggies", "Utah State"))).toBe(2)
    expect(labelScore("Ute", team("Utah Utes", "Utah"))).toBe(0) // a one-word prefix needs 4 letters
    expect(labelScore("", team("X", "X"))).toBe(0)
  })

  it("finds the game by both teams and the date, and refuses ties", () => {
    const games = parseScoreboard(fixture("espn-nba-20261206.json"), "nba", NOW)
    const m = matchGame(games, "Los Angeles C", "Minnesota", "2026-12-06", "LACMIN")!
    expect(m.game.home.abbr).toBe("MIN")
    expect(m.aIsHome).toBe(false)
    expect(sideOf(m, "Minnesota")).toBe("home")
    expect(sideOf(m, "Los Angeles C")).toBe("away")
    expect(matchGame(games, "Los Angeles C", "Minnesota", "2026-12-09")).toBeNull() // three days off
    expect(matchGame(games, "Los Angeles C", "Houston", "2026-12-06")).toBeNull() // not this pairing
    const twin = { ...games[0]!, id: "twin" }
    expect(matchGame([games[0]!, twin], games[0]!.home.location, games[0]!.away.location, "2026-12-06")).toBeNull()
    // Names that fail both ways still match when the ticker's code run is exactly the two abbreviations.
    const coded: Game = { ...games[0]!, home: team("Xx", "Xx", "HOU"), away: team("Yy", "Yy", "PHX") }
    expect(matchGame([coded], "Phoenix", "Houston", "2026-12-06", "PHXHOU")).toMatchObject({ aIsHome: false, quality: 0.5 })
  })
})

describe("Kalshi sports markets", () => {
  it("reads the date, the team codes and the two teams", () => {
    expect(parseEventTicker("KXNFLGAME-26DEC14PITJAC")).toEqual({ day: "2026-12-14", codes: "PITJAC" })
    expect(parseEventTicker("KXNFLGAME")).toEqual({ day: null, codes: null })
    expect(parseTeams("If Seattle wins by more than 7.5 points in the Dallas vs Seattle Pro Football game originally scheduled for Dec 7, 2026, then the market resolves to Yes.")).toEqual(["Dallas", "Seattle"])
    expect(parseTeams("If the teams collectively score more than 8.5 goals in the Dallas vs Vancouver NHL game originally scheduled for Dec 5, 2026")).toEqual(["Dallas", "Vancouver"])
    expect(parseTeams("If Tie is the result of the Real Betis vs Como professional Champions League soccer game originally scheduled")).toEqual(["Real Betis", "Como"])
    expect(parseTeams("If Vanderbilt wins the Vanderbilt vs California men's college basketball game originally scheduled for Dec 6, 2026")).toEqual(["Vanderbilt", "California"])
    expect(parseTeams("no teams here")).toBeNull()
  })

  it("parses winners, ties, spreads and totals", () => {
    expect(parseSportsMarket(market("KXNFLGAME-26DEC03KCLAR-KC"))).toMatchObject({ league: "nfl", kind: "winner", day: "2026-12-03", teams: ["Kansas City", "Los Angeles R"], label: "Kansas City", code: "KC" })
    expect(parseSportsMarket(market("KXEPLGAME-26DEC06TOTARS-TIE"))).toMatchObject({ league: "epl", kind: "tie", teams: ["Tottenham", "Arsenal"] })
    expect(parseSportsMarket(market("KXNFLSPREAD-26DEC07DALSEA-SEA8"))).toMatchObject({ kind: "spread", label: "Seattle", code: "SEA", line: 7.5 })
    expect(parseSportsMarket(market("KXEPLSPREAD-26DEC06TOTARS-TOT2"))).toMatchObject({ kind: "spread", label: "Tottenham", line: 1.5 })
    expect(parseSportsMarket(market("KXNFLTOTAL-26DEC07DALSEA-52"))).toMatchObject({ kind: "total", line: 51.5, teams: ["Dallas", "Seattle"] })
    expect(parseSportsMarket(market("KXNCAAMBGAME-26DEC06VANCAL-VAN"))).toMatchObject({ league: "ncaab", label: "Vanderbilt" })
    // Partial-game series are not this model's.
    expect(parseSportsMarket({ ...market("KXNFLTOTAL-26DEC07DALSEA-52"), series_ticker: "KXNFL1HTOTAL" })).toBeNull()
    expect(parseSportsMarket(market("KXBTCD-26DEC0317-T56499.99"))).toBeNull()
  })
})

describe("pricing math", () => {
  it("de-vigs lines and centres the margin and total on the book's prices", () => {
    const [kc] = parseScoreboard(fixture("espn-nfl-20261203.json"), "nfl", NOW)
    const v = viewOf(kc!.line!, "nfl")!
    expect(v.pHome + v.pAway).toBeCloseTo(1, 9)
    expect(v.pAway).toBeCloseTo(0.5242, 3) // −120 / +102
    expect(v.margin).toBeCloseTo(-1.4, 1) // LAR +1.5, priced −111/−108
    expect(v.total).toBeCloseTo(43.1, 1) // 42.5, over −118
    expect(normalInv(0.975)).toBeCloseTo(1.96, 3)
    expect(normalInv(0.5)).toBeCloseTo(0, 6)
  })

  it("fits soccer's scoring rates to the 1X2 and the total", () => {
    const p = { home: 0.4, draw: 0.27, away: 0.33 }
    const rates = fitPoisson(p, { line: 2.5, pOver: 0.52 })
    expect(soccerTotalProb(rates, 2.5)).toBeCloseTo(0.52, 2)
    const homeWin = soccerMarginProb(rates, "home", 0.5)
    const awayWin = soccerMarginProb(rates, "away", 0.5)
    expect(homeWin - awayWin).toBeCloseTo(p.home - p.away, 2)
    expect(soccerMarginProb(rates, "home", 1.5)).toBeLessThan(homeWin)
    const noTotal = fitPoisson(p)
    expect(1 - soccerMarginProb(noTotal, "home", 0.5) - soccerMarginProb(noTotal, "away", 0.5)).toBeCloseTo(p.draw, 2)
  })
})

describe("the sports model", () => {
  const espn = espnWith([
    ["nfl", "2026-12-03", "espn-nfl-20261203.json"],
    ["nfl", "2026-12-07", "espn-nfl-20261207.json"],
    ["epl", "2026-12-06", "espn-epl-20261206.json"],
    ["ucl", "2026-12-09", "espn-ucl-20261209.json"],
    ["nba", "2026-12-06", "espn-nba-20261206.json"],
    ["ncaaf", "2026-12-04", "espn-ncaaf-20261204.json"],
  ])

  it("prices winners like the de-vigged moneyline, a soccer tie like the draw", () => {
    const model = new SportsModel(espn, noOdds(), () => settingsWith())
    const price = (t: string) => {
      const m = market(t)
      return model.price(m, parseSportsMarket(m)!, NOW, false)
    }
    const kc = price("KXNFLGAME-26DEC03KCLAR-KC")!
    expect(kc.model).toBe("sports")
    expect(kc.p_yes).toBeCloseTo(0.5242, 3)
    expect(kc.confidence).toBeGreaterThanOrEqual(0.8)
    expect(kc.inputs).toMatchObject({ game: "Kansas City Chiefs at Los Angeles Rams", ml: "home +102 / away -120" })
    expect(price("KXNFLGAME-26DEC03KCLAR-LAR")!.p_yes).toBeCloseTo(1 - kc.p_yes, 3)
    const ncaaf = price("KXNCAAFGAME-26DEC04NDSUUNM-UNM")!
    expect(ncaaf.p_yes).toBeGreaterThan(0.65)
    const tie = price("KXEPLGAME-26DEC06TOTARS-TIE")!
    const tot = price("KXEPLGAME-26DEC06TOTARS-TOT")!
    const ars = price("KXEPLGAME-26DEC06TOTARS-ARS")!
    expect(tie.p_yes + tot.p_yes + ars.p_yes).toBeCloseTo(1, 3)
    expect(ars.p_yes).toBeGreaterThan(tot.p_yes)
    const betis = price("KXUCLGAME-26DEC09RBBCOM-RBB")!
    expect(betis.inputs.home).toBe("Real Betis")
  })

  it("prices spreads and totals around the book's number, at lower confidence away from it", () => {
    const model = new SportsModel(espn, noOdds(), () => settingsWith())
    const price = (t: string) => {
      const m = market(t)
      return model.price(m, parseSportsMarket(m)!, NOW, false)!
    }
    const near = price("KXNFLSPREAD-26DEC07DALSEA-SEA6")
    const far = price("KXNFLSPREAD-26DEC07DALSEA-SEA8")
    expect(far.p_yes).toBeLessThan(near.p_yes)
    const over = [52, 53, 54].map((n) => price(`KXNFLTOTAL-26DEC07DALSEA-${n}`).p_yes)
    expect(over[0]!).toBeGreaterThan(over[1]!)
    expect(over[1]!).toBeGreaterThan(over[2]!)
    const soccer = price("KXEPLSPREAD-26DEC06TOTARS-ARS2")
    expect(soccer.inputs.rates).toMatch(/goals/)
    expect(soccer.confidence).toBeLessThanOrEqual(0.6)
    const off = new SportsModel(espn, noOdds(), () => settingsWith((s) => (s.models.sports.spreads_and_totals = false)))
    const m = market("KXNFLSPREAD-26DEC07DALSEA-SEA6")
    expect(off.price(m, parseSportsMarket(m)!, NOW, false)).toBeNull()
  })

  it("stops at the start unless in-play entries are on, and prices nothing for a league switched off", () => {
    const m = market("KXNFLGAME-26DEC03KCLAR-KC")
    const spec = parseSportsMarket(m)!
    const kickoff = new Date("2026-12-04T01:20:00Z")
    const live = new EspnFeed(fakeFetch([]).request, silentLogger)
    live.load("nfl", "2026-12-03", parseScoreboard(fixture("espn-nfl-20261203.json"), "nfl", kickoff), kickoff)
    expect(new SportsModel(live, noOdds(), () => settingsWith()).price(m, spec, kickoff, false)).toBeNull()
    const inPlay = new SportsModel(live, noOdds(), () => settingsWith((s) => (s.models.sports.in_play_entries = true))).price(m, spec, kickoff, false)!
    expect(inPlay.confidence).toBeLessThan(0.5)
    expect(new SportsModel(espn, noOdds(), () => settingsWith((s) => (s.models.sports.leagues = ["nba"]))).price(m, spec, NOW, false)).toBeNull()
    expect(new SportsModel(espn, noOdds(), () => settingsWith((s) => (s.models.sports.enabled = false))).price(m, spec, NOW, false)).toBeNull()
    // A board not read for six hours is too old to price from.
    expect(new SportsModel(espn, noOdds(), () => settingsWith()).price(m, spec, new Date(NOW.getTime() + 7 * 3_600_000), false)).toBeNull()
    const final = new EspnFeed(fakeFetch([]).request, silentLogger)
    final.load("nfl", "2026-12-03", parseScoreboard(fixture("espn-nfl-20261203.json"), "nfl", NOW).map((g) => ({ ...g, state: "post" as const })), NOW)
    expect(new SportsModel(final, noOdds(), () => settingsWith((s) => (s.models.sports.in_play_entries = true))).price(m, spec, NOW, false)).toBeNull()
  })

  it("takes NBA lines from The Odds API (ESPN shows none) and asks for a refresh before a flagged game", () => {
    const odds = new OddsApiFeed({ request: fakeFetch([]).request, log: silentLogger, key: "k".repeat(20), dailyCredits: () => 16, spreadsAndTotals: () => true })
    odds.want(["nba"])
    odds.setGames("nba", parseOddsEvents(fixture("odds-api-nba.json"), "nba", NOW), NOW)
    const model = new SportsModel(espn, odds, () => settingsWith())
    const m = market("KXNBAGAME-26DEC06LACMIN-MIN")
    const fv = model.price(m, parseSportsMarket(m)!, NOW, false)!
    expect(fv.p_yes).toBeGreaterThan(0.73)
    expect(fv.p_yes).toBeLessThan(0.76)
    expect(fv.inputs.book).toBe("3 books (The Odds API)")
    expect(new SportsModel(espn, noOdds(), () => settingsWith()).price(m, parseSportsMarket(m)!, NOW, false)).toBeNull()
    // Within 3 hours of the start a held market asks for a fresh pull.
    const before = new Date("2026-12-06T22:30:00Z")
    model.price(m, parseSportsMarket(m)!, before, true)
    expect((odds as unknown as { refresh: Set<string> }).refresh.has("nba")).toBe(true)
  })

  it("explains the game, the line and the model in a few sentences", () => {
    const model = new SportsModel(espn, noOdds(), () => settingsWith())
    const m = market("KXNFLGAME-26DEC03KCLAR-KC")
    const text = model.explain(m, parseSportsMarket(m)!, NOW)
    expect(text).toContain("Kansas City Chiefs at Los Angeles Rams")
    expect(text).toContain("moneyline home +102, away -120")
    expect(text).toMatch(/Model: Yes 52\.\d%/)
    const nhl = market("KXNHLGAME-26DEC09SJLA-SJ")
    expect(model.explain(nhl, parseSportsMarket(nhl)!, NOW)).toContain("No game found")
  })

  it("lists the boards and the Odds API leagues the universe needs", () => {
    const model = new SportsModel(espn, noOdds(), () => settingsWith())
    const specs = ["KXNFLGAME-26DEC03KCLAR-KC", "KXNBAGAME-26DEC06LACMIN-MIN", "KXNBAGAME-26DEC06LALOKC-OKC", "KXNHLGAME-26DEC09SJLA-SJ", "KXEPLGAME-26DEC06TOTARS-TIE"].map((t) => parseSportsMarket(market(t))!)
    const w = model.wants(specs)
    expect([...w.boards.keys()].sort()).toEqual(["epl", "nba", "nfl", "nhl"])
    expect([...w.boards.get("nba")!]).toEqual(["2026-12-06"])
    expect(w.oddsLeagues).toEqual(["nba", "nhl"]) // busiest first; ESPN carries NFL and EPL lines
  })
})
