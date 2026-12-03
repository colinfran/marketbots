import { silentLogger } from "@mb/engine-kit/log"
import { describe, expect, it } from "vitest"
import { NwsFeed, parseForecast, parseObservations } from "../../src/feeds/nws"
import { OpenMeteoFeed, parseEnsemble } from "../../src/feeds/open-meteo"
import { memberBracketProb, parseBracket, parseWeatherMarket, STATIONS, WEATHER_SERIES, WeatherModel, weatherView } from "../../src/models/weather"
import { fakeFetch, fixture, kalshiMarkets, market, marketDoc, marketsOf, settingsWith } from "./helpers"

const NOW = new Date("2026-12-03T08:00:00Z")

/** Every daily temperature series with open markets on 2026-12-02 (Kalshi's public API). */
const SERIES_ON_12_02 =
  "KXHIGHAUS KXHIGHCHI KXHIGHDEN KXHIGHLAX KXHIGHMIA KXHIGHNY KXHIGHPHIL KXHIGHTATL KXHIGHTBOS KXHIGHTDAL KXHIGHTDC KXHIGHTEWR KXHIGHTHOU KXHIGHTLV KXHIGHTMIN KXHIGHTNOLA KXHIGHTOKC KXHIGHTPHX KXHIGHTSAN KXHIGHTSATX KXHIGHTSDF KXHIGHTSEA KXHIGHTSFO KXHIGHTTTN KXLOWTATL KXLOWTAUS KXLOWTBOS KXLOWTCHI KXLOWTDAL KXLOWTDC KXLOWTDEN KXLOWTEWR KXLOWTHOU KXLOWTLAX KXLOWTLV KXLOWTMIA KXLOWTMIN KXLOWTNOLA KXLOWTNYC KXLOWTOKC KXLOWTPHIL KXLOWTPHX KXLOWTSAN KXLOWTSATX KXLOWTSDF KXLOWTSEA KXLOWTSFO KXLOWTTTN".split(" ")

const ens = () => parseEnsemble(fixture("open-meteo-ensemble-nyc.json"), new Date("2026-12-03T07:53:00Z"))
const nwsFc = () => parseForecast(fixture("nws-forecast-nyc.json"), new Date("2026-12-03T07:53:00Z"))
const obs = () => parseObservations(fixture("nws-observations-knyc.json"), "2026-12-03", new Date("2026-12-03T07:53:00Z"))

describe("weather markets", () => {
  it("maps every city series to a station, high or low, with a standard-time zone", () => {
    for (const s of SERIES_ON_12_02) expect(WEATHER_SERIES[s], s).toBeDefined()
    expect(Object.keys(WEATHER_SERIES)).toHaveLength(48)
    for (const { station, kind } of Object.values(WEATHER_SERIES)) {
      const st = STATIONS[station]!
      expect(st.tz).toBe(`Etc/GMT+${-st.stdOffset}`)
      expect(st.icao).toMatch(/^K[A-Z]{3}$/)
      expect(["high", "low"]).toContain(kind)
    }
    expect(WEATHER_SERIES.KXHIGHCHI).toEqual({ station: "MDW", kind: "high" }) // Chicago settles on Midway
    expect(WEATHER_SERIES.KXLOWTDAL).toEqual({ station: "DFW", kind: "low" })
  })

  it("parses each fixture market's station from its rules and its bracket", () => {
    const weather = kalshiMarkets().filter((k) => WEATHER_SERIES[k.event_ticker.split("-")[0]!])
    expect(weather.length).toBeGreaterThan(20)
    for (const k of weather) {
      const spec = parseWeatherMarket(marketDoc(k))
      expect(spec, k.ticker).not.toBeNull()
      expect(k.rules_primary).toContain(spec!.station.cli)
    }
    expect(parseWeatherMarket(market("KXHIGHCHI-26DEC03-B59.5"))).toMatchObject({ station: { icao: "KMDW" }, kind: "high", day: "2026-12-03", lo: 58.5, hi: 60.5 })
    // A market naming another station is not priced as this one.
    const wrong = market("KXHIGHNY-26DEC03-B56.5", { rules: "If the maximum temperature recorded at LaGuardia (CLILGA) for Dec 3, 2026, is between 56-57°…" })
    expect(parseWeatherMarket(wrong)).toBeNull()
  })

  it("reads brackets from titles and sub-titles as continuous edges", () => {
    expect(parseBracket("Will the maximum temperature be >72° on Dec 3, 2026?", null)).toMatchObject({ lo: 72.5, hi: null })
    expect(parseBracket("Will the maximum temperature be <65° on Dec 3, 2026?", null)).toMatchObject({ lo: null, hi: 64.5 })
    expect(parseBracket("Will the maximum temperature be 71-72° on Dec 3, 2026?", null)).toMatchObject({ lo: 70.5, hi: 72.5 })
    expect(parseBracket("Highest temperature?", "73° or above")).toMatchObject({ lo: 72.5, hi: null })
    expect(parseBracket("Highest temperature?", "64° or below")).toMatchObject({ lo: null, hi: 64.5 })
    expect(parseBracket("Highest temperature?", "71° to 72°")).toMatchObject({ lo: 70.5, hi: 72.5 })
    expect(parseBracket("Will the minimum temperature be <-3° on Jan 3?", null)).toMatchObject({ hi: -3.5 })
    expect(parseBracket("Rain?", "Yes")).toBeNull()
  })
})

describe("the weather math", () => {
  it("bounds a member's extreme by what was already observed", () => {
    // High: observed 60 so far, the rest of the day N(55, 1.5): the high is 60, never below.
    expect(memberBracketProb("high", 55, 1.5, null, 59.5, 60)).toBe(0)
    expect(memberBracketProb("high", 55, 1.5, 59.5, 60.5, 60)).toBeGreaterThan(0.99)
    expect(memberBracketProb("high", 62, 1.5, 61.5, 62.5, 60)).toBeCloseTo(0.26, 2)
    // Low: observed 40 so far: the low is at most 40.
    expect(memberBracketProb("low", 45, 1.5, 40.5, null, 40)).toBe(0)
    expect(memberBracketProb("low", 38, 1.5, null, 40.5, 40)).toBe(1)
    // Nothing left to come: the observation decides.
    expect(memberBracketProb("high", null, 1.5, 59.5, 60.5, 60)).toBe(1)
  })

  it("prices a city's brackets so that they sum to one, from the real ensemble, NWS and observations", () => {
    for (const ev of ["KXHIGHNY-26DEC03", "KXLOWTNYC-26DEC03"]) {
      const specs = marketsOf(ev).map((m) => parseWeatherMarket(m)!)
      expect(specs).toHaveLength(6)
      const kind = specs[0]!.kind
      const fc = nwsFc()
      const views = specs.map((s) => weatherView(s, ens(), { forecast: (kind === "high" ? fc.highs : fc.lows)["2026-12-03"]!, observed: obs() }, 1.5, NOW)!)
      const total = views.reduce((sum, v) => sum + v.p, 0)
      expect(total, ev).toBeGreaterThan(0.97)
      expect(total, ev).toBeLessThan(1.03)
      expect(views[0]!.inputs).toMatchObject({ members: 82, nws: kind === "high" ? 57 : 41, now_obs: 45 })
    }
  })

  it("moves the members toward the latest reading (the ECMWF members start 8 °F too cold here)", () => {
    const spec = parseWeatherMarket(market("KXLOWTNYC-26DEC03-T41"))!
    const withNow = weatherView(spec, ens(), { forecast: 41, observed: obs() }, 1.5, NOW)!
    const without = weatherView(spec, ens(), { forecast: 41, observed: null }, 1.5, NOW)!
    expect(withNow.p).toBeGreaterThan(without.p) // the low is likelier to stay above 41 once corrected
    expect(Number(withNow.inputs.expected)).toBeGreaterThan(Number(without.inputs.expected))
  })

  it("has nothing to say once the day is over, without an ensemble, or from a stale one", () => {
    const spec = parseWeatherMarket(market("KXHIGHNY-26DEC03-B56.5"))!
    expect(weatherView(spec, ens(), { forecast: 57, observed: null }, 1.5, new Date("2026-12-04T05:00:00Z"))).toBeNull()
    expect(weatherView(spec, null, { forecast: 57, observed: null }, 1.5, NOW)).toBeNull()
    expect(weatherView(spec, ens(), { forecast: 57, observed: null }, 1.5, new Date("2026-12-04T04:00:00Z"))!.confidence).toBeLessThan(0.75)
    const v = weatherView(spec, ens(), { forecast: null, observed: null }, 1.5, NOW)!
    expect(v.confidence).toBeLessThan(0.75) // no NWS forecast
  })

  it("prices and explains through the model, and nothing when weather is switched off", () => {
    const om = new OpenMeteoFeed(fakeFetch([]).request, silentLogger)
    om.set("NYC", ens())
    const nws = new NwsFeed(fakeFetch([]).request, silentLogger)
    nws.set("NYC", { forecast: nwsFc(), observations: obs() })
    const spec = parseWeatherMarket(market("KXHIGHNY-26DEC03-B56.5"))!
    const model = new WeatherModel(om, nws, () => settingsWith())
    const fv = model.price(spec, NOW)!
    expect(fv).toMatchObject({ model: "weather", inputs: { station: "New York (Central Park) (KNYC)", bracket: "56–57°", nws: 57 } })
    expect(fv.p_yes).toBeGreaterThan(0.2)
    expect(fv.p_yes).toBeLessThan(0.6)
    expect(model.explain(spec, NOW)).toMatch(/NWS forecast 57°F .* Observed so far today: high 46°F/)
    expect(new WeatherModel(om, nws, () => settingsWith((s) => (s.models.weather.enabled = false))).price(spec, NOW)).toBeNull()
    expect(model.wants([spec], NOW).stations.get("NYC")).toMatchObject({ today: true })
    const tomorrow = parseWeatherMarket(market("KXHIGHNY-26DEC03-B56.5", { event_ticker: "KXHIGHNY-26DEC04" }))!
    expect(model.wants([tomorrow], NOW).stations.get("NYC")).toMatchObject({ today: false })
  })
})
