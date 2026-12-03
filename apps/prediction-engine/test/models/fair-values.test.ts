import { silentLogger } from "@mb/engine-kit/log"
import type { Settings } from "@mb/prediction-core/settings"
import { describe, expect, it } from "vitest"
import { distrustFar, FairValues, specOf } from "../../src/models/index"
import { fakeFetch, fixtureText, market, settingsWith } from "./helpers"

const NOW = new Date("2026-12-03T08:00:00Z")

const routes = (krakenDown = false) =>
  fakeFetch([
    [/site\.api\.espn\.com.*football\/nfl/, fixtureText("espn-nfl-20261203.json")],
    [/ensemble-api\.open-meteo\.com/, fixtureText("open-meteo-ensemble-nyc.json")],
    [/api\.weather\.gov\/points/, fixtureText("nws-points-nyc.json")],
    [/api\.weather\.gov\/gridpoints/, fixtureText("nws-forecast-nyc.json")],
    [/api\.weather\.gov\/stations/, fixtureText("nws-observations-knyc.json")],
    [/api\.kraken\.com.*Ticker/, krakenDown ? new Error("Kraken 503") : fixtureText("kraken-ticker.json")],
    [/api\.kraken\.com.*OHLC/, krakenDown ? new Error("Kraken 503") : fixtureText("kraken-ohlc-xbtusd.json")],
  ])

const universe = () => [
  market("KXNFLGAME-26DEC03KCLAR-KC"),
  market("KXHIGHNY-26DEC03-B56.5"),
  market("KXBTCD-26DEC0317-T56249.99"),
  market("KXRAIN-26DEC03-WPB"),
]

const build = (request: ReturnType<typeof routes>["request"], settings: Settings = settingsWith()) =>
  new FairValues({ request, log: silentLogger, settings: () => settings, env: { ODDS_API_KEY: null }, now: () => NOW })

const warm = async (fv: FairValues) => {
  for (let i = 0; i < 4; i++) await fv.tick()
}

describe("FairValues", () => {
  it("fetches only what the universe needs, then prices each model's markets from the cache", async () => {
    const { request, calls } = routes()
    const fv = build(request)
    const markets = universe()
    fv.want(markets)
    await warm(fv)
    const hosts = new Set(calls.map((c) => new URL(c.url).host))
    expect([...hosts].sort()).toEqual(["api.kraken.com", "api.weather.gov", "ensemble-api.open-meteo.com", "site.api.espn.com"])
    expect(calls.filter((c) => c.url.includes("espn")).map((c) => c.url)).toEqual(["https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=20261203"])

    const [nfl, weather, btc, rain] = markets.map((m) => fv.price(m))
    expect(nfl).toMatchObject({ model: "sports", p_yes: expect.closeTo(0.524, 2) })
    expect(weather).toMatchObject({ model: "weather", inputs: { nws: 57 } })
    expect(btc).toMatchObject({ model: "levels", inputs: { asset: "Bitcoin" } })
    expect(rain).toBeNull()
    for (const v of [nfl, weather, btc]) {
      expect(v!.confidence).toBeGreaterThan(0)
      expect(v!.confidence).toBeLessThanOrEqual(1)
      expect(v!.at).toEqual(NOW)
    }
    expect(fv.inPlay(markets[0]!)).toBe(false)
    expect(fv.inPlay(markets[0]!, new Date("2026-12-04T01:16:00Z"))).toBe(true)
    expect(fv.inPlay(markets[1]!)).toBeNull()
    expect(fv.inPlay(market("KXEPLGAME-26DEC06TOTARS-TIE"))).toBeNull()
    expect(fv.explain(markets[3]!)).toMatch(/Rain markets have no model/)
    expect(fv.explain(markets[0]!)).toContain("Kansas City Chiefs at Los Angeles Rams")
    expect(fv.explain(market("KXEPLGAME-26DEC06TOTARS-TIE"))).toContain("No game found")

    const h = fv.health()
    expect(Object.keys(h).sort()).toEqual(["espn", "kraken", "nws", "odds_api", "open_meteo", "yahoo"])
    expect(h.espn.state).toBe("ok")
    expect(h.odds_api.state).toBe("disabled")
    expect(h.yahoo.state).toBe("unknown") // nothing wanted from it
  })

  it("keeps the other models going when one feed fails", async () => {
    const { request } = routes(true)
    const fv = build(request)
    const markets = universe()
    fv.want(markets)
    await warm(fv)
    expect(fv.price(markets[2]!)).toBeNull()
    expect(fv.price(markets[0]!)).not.toBeNull()
    expect(fv.price(markets[1]!)).not.toBeNull()
    expect(fv.health().kraken).toMatchObject({ state: "down", last_error: "Kraken 503" })
  })

  it("makes no requests and no prices for models switched off", async () => {
    const { request, calls } = routes()
    const settings = settingsWith((s) => {
      s.models.sports.enabled = false
      s.models.weather.enabled = false
      s.models.levels.enabled = false
    })
    const fv = build(request, settings)
    fv.want(universe())
    await warm(fv)
    expect(calls).toEqual([])
    expect(universe().map((m) => fv.price(m))).toEqual([null, null, null, null])
    expect(Object.values(fv.health()).every((h) => h.state === "disabled")).toBe(true)
  })

  it("trusts a value far from the market less", () => {
    const fv = { model: "sports" as const, p_yes: 0.8, confidence: 0.85, inputs: {}, at: NOW }
    expect(distrustFar(fv, { yes_bid: 0.4, yes_ask: 0.42, last: null })).toMatchObject({ confidence: 0.6, inputs: { far_from_market: 0.39 } })
    expect(distrustFar(fv, { yes_bid: 0.7, yes_ask: 0.72, last: null })).toBe(fv)
    expect(distrustFar(fv, { yes_bid: null, yes_ask: null, last: null })).toBe(fv)
  })

  it("classifies markets by series, rules and title", () => {
    expect(specOf(market("KXNFLSPREAD-26DEC07DALSEA-SEA8"))?.model).toBe("sports")
    expect(specOf(market("KXLOWTNYC-26DEC03-T41"))?.model).toBe("weather")
    expect(specOf(market("KXNATGASD-26DEC0317-T3.500"))?.model).toBe("levels")
    expect(specOf(market("KXGOLDD-26DEC0317-T3674"))).toBeNull()
    expect(specOf(market("KXRAIN-26DEC03-WPB"))).toBeNull()
  })

  it("starts and stops its timer", async () => {
    const { request } = routes()
    const fv = build(request)
    fv.start()
    fv.start()
    fv.stop()
    fv.stop()
    expect(fv.price(market("KXNFLGAME-26DEC03KCLAR-KC"))).toBeNull() // nothing wanted, nothing fetched
  })
})
