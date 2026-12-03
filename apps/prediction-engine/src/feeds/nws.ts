import type { Logger } from "@mb/engine-kit/log"
import { type Fetch, FeedStatus, isNum, parseJson, Schedule } from "./feed"

/**
 * The National Weather Service's API (api.weather.gov, no key, a User-Agent with a contact is
 * required; the engine's default has one): the point forecast's daytime highs and overnight lows
 * per date, to recentre the ensemble, and the station's observations since the start of the
 * climate day, which bound the day's high and low from below and above. The point's forecast URL
 * is looked up once; forecasts are read hourly, observations every 10 minutes for stations with a
 * market on today's date.
 */

export type NwsStation = { lat: number; lon: number; icao: string; /** UTC offset of local standard time, hours (−5 for New York). */ stdOffset: number }

export type NwsForecast = {
  at: Date
  /** Local date (YYYY-MM-DD) → the daytime period's temperature, °F. */
  highs: Record<string, number>
  /** Local date → the overnight low ending that morning, °F. */
  lows: Record<string, number>
}

export type NwsObservations = {
  at: Date
  /** The climate day (local standard) these cover. */
  day: string
  /** The highest and lowest readings so far, °F, each with the half-width of its rounding (0.9 °F for a whole-°C reading, 0.1 otherwise). */
  max: { value: number; half: number } | null
  min: { value: number; half: number } | null
  /** The newest reading, for the nowcast correction. */
  latest: { value: number; at: Date } | null
  count: number
}

const HEADERS = { accept: "application/geo+json" }

export const pointsUrl = (s: Pick<NwsStation, "lat" | "lon">) => `https://api.weather.gov/points/${s.lat.toFixed(4)},${s.lon.toFixed(4)}`
export const observationsUrl = (icao: string, start: Date) => `https://api.weather.gov/stations/${icao}/observations?start=${start.toISOString().replace(/\.\d{3}Z$/, "Z")}`

type Raw = Record<string, unknown>

export const parsePoints = (body: unknown): string => {
  const url = ((body as Raw)?.properties as Raw | undefined)?.forecast
  if (typeof url !== "string" || !url.startsWith("https://api.weather.gov/")) throw new Error("NWS points: no forecast URL")
  return url
}

/** The local date of an ISO time with its own offset ("2026-12-03T06:00:00-05:00" → "2026-12-03"). */
const localDate = (iso: string) => iso.slice(0, 10)

export const parseForecast = (body: unknown, at: Date): NwsForecast => {
  const periods = (((body as Raw)?.properties as Raw | undefined)?.periods ?? []) as Raw[]
  if (!Array.isArray(periods) || !periods.length) throw new Error("NWS forecast: no periods")
  const highs: Record<string, number> = {}
  const lows: Record<string, number> = {}
  for (const p of periods) {
    const start = typeof p.startTime === "string" ? p.startTime : ""
    const end = typeof p.endTime === "string" ? p.endTime : ""
    let temp = isNum(p.temperature) ? p.temperature : null
    if (temp === null || !start) continue
    if (p.temperatureUnit === "C") temp = temp * 1.8 + 32
    if (p.isDaytime === true) highs[localDate(start)] ??= temp
    // An overnight period ends on the morning of the date whose low it forecasts.
    else if (end) lows[localDate(end)] ??= temp
  }
  return { at, highs, lows }
}

const toF = (c: number) => (c * 9) / 5 + 32

/** Observations as the day's extremes so far. The 5-minute ASOS readings come in whole °C (±0.9 °F); the hourly ones in tenths. */
export const parseObservations = (body: unknown, day: string, at: Date): NwsObservations => {
  const features = ((body as Raw)?.features ?? []) as Raw[]
  let max: NwsObservations["max"] = null
  let min: NwsObservations["min"] = null
  let latest: NwsObservations["latest"] = null
  let count = 0
  for (const f of Array.isArray(features) ? features : []) {
    const p = (f.properties ?? {}) as Raw
    const t = (p.temperature ?? {}) as Raw
    const qc = typeof t.qualityControl === "string" ? t.qualityControl : "V"
    if (!isNum(t.value) || qc === "X" || qc === "Q") continue
    const value = toF(t.value)
    const half = Number.isInteger(t.value) ? 0.9 : 0.1
    if (!max || value > max.value) max = { value, half }
    if (!min || value < min.value) min = { value, half }
    count++
    const ts = new Date(String(p.timestamp))
    if (!Number.isNaN(ts.getTime()) && (!latest || ts > latest.at)) latest = { value, at: ts }
  }
  return { at, day, max, min, latest, count }
}

/** The climate day (local standard time) of an instant, and its start. */
export const climateDay = (now: Date, stdOffset: number) => {
  const local = new Date(now.getTime() + stdOffset * 3_600_000)
  const day = local.toISOString().slice(0, 10)
  const start = new Date(Date.parse(`${day}T00:00:00Z`) - stdOffset * 3_600_000)
  return { day, start }
}

const MIN = 60_000

export class NwsFeed {
  readonly status = new FeedStatus()
  private readonly schedule = new Schedule()
  private readonly forecastUrls = new Map<string, string>()
  private readonly forecasts = new Map<string, NwsForecast>()
  private readonly observations = new Map<string, NwsObservations>()
  /** Station id → the station and whether a market settles on today's climate day. */
  private wanted = new Map<string, { station: NwsStation; today: boolean }>()

  constructor(
    private readonly request: Fetch,
    private readonly log: Logger,
  ) {}

  want(stations: Map<string, { station: NwsStation; today: boolean }>) {
    this.wanted = stations
  }

  forecast(id: string): NwsForecast | null {
    return this.forecasts.get(id) ?? null
  }

  observed(id: string, day: string): NwsObservations | null {
    const o = this.observations.get(id)
    return o && o.day === day ? o : null
  }

  async tick(now: Date) {
    const t = now.getTime()
    const jobs: { key: string; every: number; run: () => Promise<void> }[] = []
    for (const [id, { station, today }] of this.wanted) {
      jobs.push({ key: `fc:${id}`, every: 60 * MIN, run: () => this.readForecast(id, station, now) })
      if (today) jobs.push({ key: `obs:${id}`, every: 10 * MIN, run: () => this.readObservations(id, station, now) })
    }
    const due = jobs.filter((j) => this.schedule.due(j.key, t)).sort((a, b) => this.schedule.overdue(b.key, t) - this.schedule.overdue(a.key, t))
    for (const job of due.slice(0, 2)) {
      try {
        await this.schedule.run(job.key, t, job.every, job.run)
        this.status.ok(now, `${this.forecasts.size} forecasts, ${this.observations.size} stations observed`)
      } catch (error) {
        this.status.fail(error)
        this.log.warn("nws request failed", { job: job.key, error })
      }
    }
  }

  private async readForecast(id: string, station: NwsStation, now: Date) {
    let url = this.forecastUrls.get(id)
    if (!url) {
      const { text } = await this.request(pointsUrl(station), { headers: HEADERS, timeoutMs: 20_000 })
      url = parsePoints(parseJson(text, "NWS points"))
      this.forecastUrls.set(id, url)
    }
    const { text } = await this.request(url, { headers: HEADERS, timeoutMs: 20_000 })
    this.forecasts.set(id, parseForecast(parseJson(text, "NWS forecast"), now))
  }

  private async readObservations(id: string, station: NwsStation, now: Date) {
    const { day, start } = climateDay(now, station.stdOffset)
    const { text } = await this.request(observationsUrl(station.icao, start), { headers: HEADERS, timeoutMs: 20_000 })
    this.observations.set(id, parseObservations(parseJson(text, "NWS observations"), day, now))
  }

  /** Loads data directly (tests). */
  set(id: string, data: { forecast?: NwsForecast; observations?: NwsObservations }) {
    if (data.forecast) this.forecasts.set(id, data.forecast)
    if (data.observations) this.observations.set(id, data.observations)
  }
}
