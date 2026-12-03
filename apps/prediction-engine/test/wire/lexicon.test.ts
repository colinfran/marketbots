import { describe, expect, it } from "vitest"
import { EntityIndex } from "../../src/wire/entities"
import { predictionLexicon } from "../../src/wire/lexicon"
import { MARKETS } from "./markets"

const index = new EntityIndex()
index.setMarkets(MARKETS)
const lx = predictionLexicon(index)

describe("prediction lexicon", () => {
  it("tags the given entities a headline names, in the headline's order", () => {
    const symbols = ["team:nfl:kc", "team:nfl:lar", "person:jensen-huang", "org:nvidia"]
    expect(lx.tag("Rams edge Chiefs in Thursday thriller", symbols)).toEqual(["team:nfl:lar", "team:nfl:kc"])
    expect(lx.tag("Sen. Elizabeth Warren speaks on Nvidia and Jensen Huang ahead of hearing", symbols)).toEqual(["org:nvidia", "person:jensen-huang"])
    // Only the symbols asked about: the universe may not include everything the index knows.
    expect(lx.tag("Rams edge Chiefs in Thursday thriller", ["team:nfl:kc"])).toEqual(["team:nfl:kc"])
    expect(lx.tag("Nothing to see here", symbols)).toEqual([])
  })

  it("classifies real headlines into the prediction categories", () => {
    const cases: [string, string][] = [
      ["Saints don't plan to put Tyler Shough on IR due to shoulder injury", "injury"],
      ["Ollie Gordon: Limited in Wednesday's practice", "injury"],
      ["Chiefs rule out WR Rashee Rice for Thursday's game", "injury"],
      ["RJ Harvey: Logs full practice Wednesday", "lineup"],
      ["Jets name Tyrod Taylor the starter for Sunday", "lineup"],
      ["Commissioner suspends Pacers guard for two games", "suspension"],
      ["Colorado State fires athletic director Weber, others in wake of Mora dismissal", "coaching_change"],
      ["Sources: Cincinnati targeting Michigan DC Jay Hill to be next football coach", "general"],
      ["Bills acquire WR in deal with Saints", "trade_signing"],
      ["Hyland hits winning jumper as Timberwolves rally past Clippers 124-122 after trailing by 23 at half", "game_result"],
      ["Mamdani leads by 12 points in new Siena poll", "poll"],
      ["AP: Blake Miguez wins the Louisiana runoff", "election_result"],
      ["Supreme Court tackles its latest gun controversy in test of AR-15-style weapons bans", "legal_ruling"],
      ["Federal judge blocks the administration's tariff order", "legal_ruling"],
      ["Trump signs an executive order on AI chips", "policy_statement"],
      ["CPI rose 0.3% in November, hotter than expected", "macro_release"],
      ["AAA national average gas price $3.496 (yesterday $3.489)", "macro_release"],
      ["Denver: Winter Weather Advisory issued December 2 at 8:39PM MST", "weather_alert"],
      ["Denver forecast high for 2026-12-04 now 52°F, was 49°F (NWS)", "forecast_change"],
      ["Jensen Huang named TIME's Person of the Year", "award"],
      ["SpaceX launches 24 Starlink satellites on Falcon 9", "launch"],
      ["'Dune: Part Three' tops the box office with $180 million opening weekend", "entertainment"],
      ["Line move: Kansas City Chiefs 52% → 58% to beat Los Angeles Rams", "line_move"],
      ["Short news: Week 47", "general"],
    ]
    for (const [title, category] of cases) expect([title, lx.classify(title)]).toEqual([title, category])
  })

  it("falls back to the source's hint, then general", () => {
    expect(lx.classify("Something happened", "entertainment")).toBe("entertainment")
    expect(lx.classify("Something happened")).toBe("general")
  })

  it("votes a direction only when one side's words appear", () => {
    expect(lx.polarity("Chiefs rule out WR Rashee Rice")).toBe(-1)
    expect(lx.polarity("Vanderbilt beats Duke to clinch the title")).toBe(1)
    expect(lx.polarity("Rams win but lose their QB to injury")).toBe(0)
    expect(lx.polarity("Schedule released for week 14")).toBe(0)
  })

  it("keeps market-wide only what matters to every holding", () => {
    expect(lx.marketWide("Fed cuts rates by a quarter point", "macro_release")).toBe(true)
    expect(lx.marketWide("Congress heads toward a government shutdown", "general")).toBe(true)
    expect(lx.marketWide("Celebrity chef opens a restaurant", "general")).toBe(false)
  })

  it("scales injuries and results by how definitive they are", () => {
    expect(lx.baseSeverity?.("Mahomes ruled out for Thursday", "injury")).toBe(90)
    expect(lx.baseSeverity?.("Mahomes questionable for Thursday", "injury")).toBe(65)
    expect(lx.baseSeverity?.("Mahomes has a sore ankle", "injury")).toBeUndefined()
    expect(lx.baseSeverity?.("AP projects Miguez the winner", "election_result")).toBe(90)
    expect(lx.baseSeverity?.("Supreme Court strikes down the law", "legal_ruling")).toBe(80)
  })
})
