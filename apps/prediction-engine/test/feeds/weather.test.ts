import { silentLogger } from "@mb/engine-kit/log"
import { describe, expect, it } from "vitest"
import { climateDay, NwsFeed, observationsUrl, parseForecast, parseObservations, parsePoints, pointsUrl } from "../../src/feeds/nws"
import { OpenMeteoFeed, openMeteoUrl, parseEnsemble } from "../../src/feeds/open-meteo"
import { fakeFetch, fixture, fixtureText } from "../models/helpers"

const AT = new Date("2026-12-03T08:00:00Z")
const NYC = { lat: 40.779, lon: -73.9693, tz: "Etc/GMT+5", icao: "KNYC", stdOffset: -5 }

describe("Open-Meteo ensemble", () => {
  it("parses 82 members of hourly temperature on the station's standard-time clock", () => {
    const e = parseEnsemble(fixture("open-meteo-ensemble-nyc.json"), AT)
    expect(e.members).toHaveLength(82)
    expect(e.models.filter((m) => m.startsWith("ncep_gefs"))).toHaveLength(31)
    expect(e.models.filter((m) => m.startsWith("ecmwf"))).toHaveLength(51)
    expect(e.times).toHaveLength(72)
    expect(new Date(e.times[0]!).toISOString()).toBe("2026-12-03T05:00:00.000Z") // local midnight, UTC−5
    expect(e.members.every((row) => row.length === 72 && row.every((v) => v > 20 && v < 80))).toBe(true)
    expect(() => parseEnsemble({ hourly: { time: ["2026-12-03T00:00"], temperature_2m_x: [1] } }, AT)).toThrow(/only 1 members/)
    expect(() => parseEnsemble({ error: true }, AT)).toThrow(/no hourly/)
  })

  it("asks for both models in °F on a fixed-offset zone, hourly per station", async () => {
    expect(openMeteoUrl(NYC)).toBe(
      "https://ensemble-api.open-meteo.com/v1/ensemble?latitude=40.779&longitude=-73.9693&hourly=temperature_2m&temperature_unit=fahrenheit&timezone=Etc%2FGMT%2B5&models=gfs_seamless,ecmwf_ifs025&forecast_days=3",
    )
    const { request, calls } = fakeFetch([[/ensemble-api/, fixtureText("open-meteo-ensemble-nyc.json")]])
    const feed = new OpenMeteoFeed(request, silentLogger)
    feed.want(new Map([["NYC", NYC]]))
    await feed.tick(AT)
    await feed.tick(new Date(AT.getTime() + 30 * 60_000))
    expect(calls).toHaveLength(1)
    expect(feed.get("NYC")?.members).toHaveLength(82)
    await feed.tick(new Date(AT.getTime() + 61 * 60_000))
    expect(calls).toHaveLength(2)
    feed.want(new Map())
    expect(feed.get("NYC")).toBeNull()
  })
})

describe("NWS", () => {
  it("reads the forecast URL, the daytime highs and the overnight lows by date", () => {
    expect(parsePoints(fixture("nws-points-nyc.json"))).toBe("https://api.weather.gov/gridpoints/OKX/34,45/forecast")
    expect(() => parsePoints({ properties: {} })).toThrow()
    const f = parseForecast(fixture("nws-forecast-nyc.json"), AT)
    expect(f.highs["2026-12-03"]).toBe(57)
    expect(f.highs["2026-12-04"]).toBe(58)
    expect(f.lows["2026-12-03"]).toBe(41) // "Overnight", ending the morning of the 3rd
    expect(f.lows["2026-12-04"]).toBe(46) // "Thursday Night"
    expect(pointsUrl(NYC)).toBe("https://api.weather.gov/points/40.7790,-73.9693")
  })

  it("keeps the day's extremes with their rounding: whole-°C readings ±0.9 °F, tenths ±0.1 °F", () => {
    const nyc = parseObservations(fixture("nws-observations-knyc.json"), "2026-12-03", AT)
    expect(nyc.count).toBe(2)
    expect(nyc.max).toEqual({ value: expect.closeTo(46.04, 2), half: 0.1 }) // 7.8 °C
    expect(nyc.min).toEqual({ value: expect.closeTo(44.96, 2), half: 0.1 }) // 7.2 °C
    expect(nyc.latest?.at.toISOString()).toBe("2026-12-03T06:51:00.000Z")
    const lax = parseObservations(fixture("nws-observations-klax.json"), "2026-12-02", AT)
    expect(lax.max?.half).toBe(0.9)
    expect(lax.max?.value).toBeCloseTo(62.6, 1) // 17 °C
    expect(parseObservations({ features: [{ properties: { temperature: { value: null } } }] }, "x", AT)).toMatchObject({ count: 0, max: null, latest: null })
  })

  it("works out the climate day in local standard time", () => {
    expect(climateDay(new Date("2026-12-03T04:59:00Z"), -5)).toEqual({ day: "2026-12-02", start: new Date("2026-12-02T05:00:00Z") })
    expect(climateDay(new Date("2026-12-03T05:00:00Z"), -5).day).toBe("2026-12-03")
    expect(climateDay(new Date("2026-07-03T04:30:00Z"), -5).day).toBe("2026-07-02") // no DST: 11:30 pm EST
  })

  it("looks the point up once, reads forecasts hourly and observations only for today's stations", async () => {
    const { request, calls } = fakeFetch([
      [/\/points\//, fixtureText("nws-points-nyc.json")],
      [/\/gridpoints\//, fixtureText("nws-forecast-nyc.json")],
      [/\/observations/, fixtureText("nws-observations-knyc.json")],
    ])
    const feed = new NwsFeed(request, silentLogger)
    feed.want(new Map([["NYC", { station: NYC, today: true }]]))
    await feed.tick(AT)
    expect(calls.map((c) => c.url)).toEqual([pointsUrl(NYC), "https://api.weather.gov/gridpoints/OKX/34,45/forecast", observationsUrl("KNYC", new Date("2026-12-03T05:00:00Z"))])
    expect(calls.every((c) => c.headers.accept === "application/geo+json")).toBe(true)
    expect(feed.forecast("NYC")?.highs["2026-12-03"]).toBe(57)
    expect(feed.observed("NYC", "2026-12-03")?.count).toBe(2)
    expect(feed.observed("NYC", "2026-12-04")).toBeNull()
    await feed.tick(new Date(AT.getTime() + 61 * 60_000))
    expect(calls.filter((c) => c.url.includes("/points/"))).toHaveLength(1)
    expect(calls.filter((c) => c.url.includes("/gridpoints/"))).toHaveLength(2)

    const other = fakeFetch([[/\/points\//, fixtureText("nws-points-nyc.json")], [/\/gridpoints\//, fixtureText("nws-forecast-nyc.json")]])
    const tomorrowOnly = new NwsFeed(other.request, silentLogger)
    tomorrowOnly.want(new Map([["NYC", { station: NYC, today: false }]]))
    await tomorrowOnly.tick(AT)
    expect(other.calls.some((c) => c.url.includes("/observations"))).toBe(false)
  })
})
