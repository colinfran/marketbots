import type { FairValue, MarketDoc } from "@mb/prediction-core/markets"
import { clampP, mean, normalCdf } from "@mb/prediction-core/models"
import type { Settings } from "@mb/prediction-core/settings"
import { climateDay, type NwsFeed, type NwsStation } from "../feeds/nws"
import type { Ensemble, EnsemblePoint, OpenMeteoFeed } from "../feeds/open-meteo"
import { parseEventTicker } from "./sports"

/**
 * The weather-ensemble model (docs/plans/PREDICTION.md §3.2) for Kalshi's daily high and low
 * temperature markets. Each series settles on one station's NWS climate report (the CLIxxx code in
 * the rules), whose day runs midnight to midnight local standard time. For each of the 82 ensemble
 * members, the day's high (low) is the extreme of the hours still to come, corrected toward the
 * station's latest reading (the correction fading over six hours), recentred three quarters of the
 * way toward NWS's point forecast, and bounded by what the station has already observed today; a
 * Gaussian kernel (the station's forecast error, `models.weather.min_kernel_sd` at least) around
 * each member gives the probability of the market's bracket. Rain markets (KXRAIN…) are left to
 * the agent: their ensemble probabilities of "any measurable rain" are poorly calibrated.
 */

export type Station = NwsStation & EnsemblePoint & { id: string; city: string; cli: string }

const st = (id: string, city: string, icao: string, lat: number, lon: number, stdOffset: number): Station => ({
  id,
  city,
  cli: `CLI${id}`,
  icao,
  lat,
  lon,
  stdOffset,
  tz: `Etc/GMT+${-stdOffset}`,
})

/** The settlement stations, by the code in their CLI report (coordinates of the ASOS site). */
export const STATIONS: Record<string, Station> = {
  LAX: st("LAX", "Los Angeles", "KLAX", 33.9382, -118.3866, -8),
  SFO: st("SFO", "San Francisco", "KSFO", 37.6197, -122.3647, -8),
  SEA: st("SEA", "Seattle", "KSEA", 47.4447, -122.3144, -8),
  SAN: st("SAN", "San Diego", "KSAN", 32.7336, -117.1831, -8),
  LAS: st("LAS", "Las Vegas", "KLAS", 36.0719, -115.1634, -8),
  DEN: st("DEN", "Denver", "KDEN", 39.8466, -104.6562, -7),
  PHX: st("PHX", "Phoenix", "KPHX", 33.4278, -112.0037, -7),
  AUS: st("AUS", "Austin", "KAUS", 30.183, -97.6799, -6),
  MDW: st("MDW", "Chicago (Midway)", "KMDW", 41.786, -87.7524, -6),
  HOU: st("HOU", "Houston (Hobby)", "KHOU", 29.6375, -95.2825, -6),
  DFW: st("DFW", "Dallas–Fort Worth", "KDFW", 32.8998, -97.0403, -6),
  MSP: st("MSP", "Minneapolis", "KMSP", 44.8848, -93.2223, -6),
  MSY: st("MSY", "New Orleans", "KMSY", 29.9934, -90.258, -6),
  OKC: st("OKC", "Oklahoma City", "KOKC", 35.3931, -97.6007, -6),
  SAT: st("SAT", "San Antonio", "KSAT", 29.5337, -98.4698, -6),
  NYC: st("NYC", "New York (Central Park)", "KNYC", 40.779, -73.9693, -5),
  MIA: st("MIA", "Miami", "KMIA", 25.7959, -80.287, -5),
  PHL: st("PHL", "Philadelphia", "KPHL", 39.8721, -75.2411, -5),
  BOS: st("BOS", "Boston", "KBOS", 42.3656, -71.0096, -5),
  ATL: st("ATL", "Atlanta", "KATL", 33.6407, -84.4277, -5),
  DCA: st("DCA", "Washington (Reagan)", "KDCA", 38.8512, -77.0402, -5),
  EWR: st("EWR", "Newark", "KEWR", 40.6895, -74.1745, -5),
  TTN: st("TTN", "Trenton", "KTTN", 40.2767, -74.8135, -5),
  SDF: st("SDF", "Louisville", "KSDF", 38.1744, -85.736, -5),
}

/** Kalshi series → station and which extreme. Checked against the rules' CLI code on every market. */
export const WEATHER_SERIES: Record<string, { station: string; kind: "high" | "low" }> = {}
const series = (station: string, high: string[], low: string[]) => {
  for (const s of high) WEATHER_SERIES[s] = { station, kind: "high" }
  for (const s of low) WEATHER_SERIES[s] = { station, kind: "low" }
}
series("LAX", ["KXHIGHLAX"], ["KXLOWTLAX"])
series("SFO", ["KXHIGHTSFO"], ["KXLOWTSFO"])
series("SEA", ["KXHIGHTSEA"], ["KXLOWTSEA"])
series("SAN", ["KXHIGHTSAN"], ["KXLOWTSAN"])
series("LAS", ["KXHIGHTLV"], ["KXLOWTLV"])
series("DEN", ["KXHIGHDEN"], ["KXLOWTDEN"])
series("PHX", ["KXHIGHTPHX"], ["KXLOWTPHX"])
series("AUS", ["KXHIGHAUS"], ["KXLOWTAUS"])
series("MDW", ["KXHIGHCHI"], ["KXLOWTCHI"])
series("HOU", ["KXHIGHTHOU"], ["KXLOWTHOU"])
series("DFW", ["KXHIGHTDAL"], ["KXLOWTDAL"])
series("MSP", ["KXHIGHTMIN"], ["KXLOWTMIN"])
series("MSY", ["KXHIGHTNOLA"], ["KXLOWTNOLA"])
series("OKC", ["KXHIGHTOKC"], ["KXLOWTOKC"])
series("SAT", ["KXHIGHTSATX"], ["KXLOWTSATX"])
series("NYC", ["KXHIGHNY"], ["KXLOWTNYC"])
series("MIA", ["KXHIGHMIA"], ["KXLOWTMIA"])
series("PHL", ["KXHIGHPHIL"], ["KXLOWTPHIL"])
series("BOS", ["KXHIGHTBOS"], ["KXLOWTBOS"])
series("ATL", ["KXHIGHTATL"], ["KXLOWTATL"])
series("DCA", ["KXHIGHTDC"], ["KXLOWTDC"])
series("EWR", ["KXHIGHTEWR"], ["KXLOWTEWR"])
series("TTN", ["KXHIGHTTTN"], ["KXLOWTTTN"])
series("SDF", ["KXHIGHTSDF"], ["KXLOWTSDF"])

export type WeatherSpec = {
  model: "weather"
  station: Station
  kind: "high" | "low"
  /** The climate day (YYYY-MM-DD). */
  day: string
  /** The bracket on a continuous scale: Kalshi's whole degrees widened by half a degree; null = open. */
  lo: number | null
  hi: number | null
  label: string
}

const NUM = "(-?\\d+(?:\\.\\d+)?)"

/** The bracket from the title (">72°", "<65°", "71-72°") or the sub-title ("73° or above", "64° or below", "71° to 72°"). */
export const parseBracket = (title: string, sub: string | null): { lo: number | null; hi: number | null; label: string } | null => {
  let m = new RegExp(`be\\s*>\\s*${NUM}°`).exec(title)
  if (m) return { lo: Number(m[1]) + 0.5, hi: null, label: `above ${m[1]}°` }
  m = new RegExp(`be\\s*<\\s*${NUM}°`).exec(title)
  if (m) return { lo: null, hi: Number(m[1]) - 0.5, label: `below ${m[1]}°` }
  m = new RegExp(`be\\s*${NUM}\\s*-\\s*${NUM}°`).exec(title)
  if (m) return { lo: Number(m[1]) - 0.5, hi: Number(m[2]) + 0.5, label: `${m[1]}–${m[2]}°` }
  const s = sub ?? ""
  m = new RegExp(`^${NUM}°\\s*or above`, "i").exec(s)
  if (m) return { lo: Number(m[1]) - 0.5, hi: null, label: `${m[1]}° or above` }
  m = new RegExp(`^${NUM}°\\s*or below`, "i").exec(s)
  if (m) return { lo: null, hi: Number(m[1]) + 0.5, label: `${m[1]}° or below` }
  m = new RegExp(`^${NUM}°\\s*to\\s*${NUM}°`, "i").exec(s)
  if (m) return { lo: Number(m[1]) - 0.5, hi: Number(m[2]) + 0.5, label: `${m[1]}–${m[2]}°` }
  return null
}

export const parseWeatherMarket = (m: Pick<MarketDoc, "series_ticker" | "event_ticker" | "title" | "yes_sub_title" | "rules">): WeatherSpec | null => {
  const s = WEATHER_SERIES[m.series_ticker]
  if (!s) return null
  const station = STATIONS[s.station]!
  // The rules name the settlement station: a market on another one is not this model's.
  const rules = m.rules ?? ""
  if (!rules.includes(station.cli)) return null
  if (!new RegExp(s.kind === "high" ? "maximum temperature" : "minimum temperature", "i").test(rules + m.title)) return null
  const { day } = parseEventTicker(m.event_ticker)
  const bracket = parseBracket(m.title, m.yes_sub_title)
  if (!day || !bracket) return null
  return { model: "weather", station, kind: s.kind, day, ...bracket }
}

// ── The math ────────────────────────────────────────────────────────────────────────────────

/**
 * P(the day's extreme lands in [lo, hi)) for one member: the extreme of the hours to come is
 * N(center, sd); the reported one is max(observed so far, that) for a high, min(…) for a low.
 */
export const memberBracketProb = (kind: "high" | "low", center: number | null, sd: number, lo: number | null, hi: number | null, observed: number | null): number => {
  const cdf = (x: number | null) => {
    if (x === null) return null
    if (center === null) {
      // Nothing left to come: the observed extreme is the answer.
      if (observed === null) return NaN
      return x >= observed ? 1 : 0
    }
    const f = normalCdf((x - center) / sd)
    if (observed === null) return f
    return kind === "high" ? (x < observed ? 0 : f) : x >= observed ? 1 : f
  }
  const upper = hi === null ? 1 : cdf(hi)!
  const lower = lo === null ? 0 : cdf(lo)!
  return Math.max(0, upper - lower)
}

const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))]!
}

/** The members' extremes over the hours of [from, to), each member's hourly values first adjusted by `adjust(member, time, value)`. */
export const memberExtremes = (e: Ensemble, kind: "high" | "low", from: number, to: number, adjust?: (member: number, t: number, v: number) => number): number[] => {
  const idx = e.times.map((t, i) => (t >= from && t < to ? i : -1)).filter((i) => i >= 0)
  if (!idx.length) return []
  const out: number[] = []
  e.members.forEach((row, m) => {
    const vals = idx.map((i) => (adjust ? adjust(m, e.times[i]!, row[i]!) : row[i]!)).filter((v) => Number.isFinite(v))
    if (vals.length) out.push(kind === "high" ? Math.max(...vals) : Math.min(...vals))
  })
  return out
}

/** Member m's value at time t (the nearest hour), or NaN. */
const valueAt = (e: Ensemble, m: number, t: number) => {
  let best = -1
  let gap = Infinity
  e.times.forEach((x, i) => {
    if (Math.abs(x - t) < gap) {
      gap = Math.abs(x - t)
      best = i
    }
  })
  return best >= 0 && gap <= 90 * 60_000 ? e.members[m]![best]! : NaN
}

const HOUR = 3_600_000
/** How far toward NWS's forecast the ensemble is moved (its hourly-sampled maxima run 2–3 °F under NWS's highs). */
export const NWS_WEIGHT = 0.75
const MAX_SHIFT = 6
/** The latest observation's error fades from each member over this time constant. */
const NOWCAST_TAU = 6 * HOUR

export type WeatherView = {
  p: number
  confidence: number
  inputs: Record<string, string | number | null>
}

export type WeatherObs = {
  max: { value: number; half: number } | null
  min: { value: number; half: number } | null
  latest: { value: number; at: Date } | null
}

export const weatherView = (spec: WeatherSpec, ens: Ensemble | null, nws: { forecast: number | null; observed: WeatherObs | null }, minKernelSd: number, now: Date): WeatherView | null => {
  if (!ens) return null
  const t = now.getTime()
  const start = Date.parse(`${spec.day}T00:00:00Z`) - spec.station.stdOffset * HOUR
  const end = start + 24 * HOUR
  if (t >= end) return null // the day is over; the report decides
  const ensAge = t - ens.at.getTime()
  if (ensAge > 24 * HOUR) return null

  const full = memberExtremes(ens, spec.kind, start, end)
  if (full.length < 20) return null
  const ensMean = mean(full)
  const nwsT = nws.forecast
  const gap = nwsT === null ? 0 : nwsT - ensMean
  const shift = Math.max(-MAX_SHIFT, Math.min(MAX_SHIFT, NWS_WEIGHT * gap))

  const obs = nws.observed
  const ext = obs ? (spec.kind === "high" ? obs.max : obs.min) : null
  const started = t > start
  // The nowcast: each member corrected by its error against the latest reading, fading over hours.
  const latest = obs?.latest && t - obs.latest.at.getTime() < 2 * HOUR ? obs.latest : null
  const errors = latest ? ens.members.map((_, m) => latest.value - valueAt(ens, m, latest.at.getTime())) : null
  const adjust = (m: number, time: number, v: number) => {
    const w = errors && Number.isFinite(errors[m]!) ? Math.exp(-Math.max(0, time - latest!.at.getTime()) / NOWCAST_TAU) : 0
    return v + w * (errors?.[m] ?? 0) + (1 - w) * shift
  }
  // The hours still to come (all of them before the day starts; without observations the past hours count as forecast).
  const from = started && ext ? t : start
  const rest = from < end ? memberExtremes(ens, spec.kind, from, end, adjust) : []
  const leadDays = Math.max(0, (start - t) / (24 * HOUR))
  const sd = Math.max(minKernelSd, minKernelSd * (1 + 0.15 * leadDays))

  const centers: (number | null)[] = rest.length ? rest : [null]
  // The observed extreme within its rounding: three points across it.
  const points: (number | null)[] = ext ? [ext.value - ext.half, ext.value, ext.value + ext.half] : [null]
  let p = 0
  for (const c of centers) for (const o of points) p += memberBracketProb(spec.kind, c, sd, spec.lo, spec.hi, o)
  p /= centers.length * points.length
  if (!Number.isFinite(p)) return null

  let confidence = 0.75
  if (nwsT === null) confidence *= 0.85
  if (Math.abs(gap) > 5) confidence *= 0.8
  if (ensAge > 13 * HOUR) confidence *= 0.6
  else if (ensAge > 7 * HOUR) confidence *= 0.85
  if (leadDays > 1.5) confidence *= 0.85
  if (full.length < 60) confidence *= 0.85
  if (started && t - start > 3 * HOUR && !latest) confidence *= 0.6

  return {
    p: clampP(p),
    confidence: Math.round(Math.min(1, confidence) * 100) / 100,
    inputs: {
      station: `${spec.station.city} (${spec.station.icao})`,
      day: spec.day,
      bracket: spec.label,
      members: full.length,
      ens_mean: round1(ensMean),
      ens_p10: round1(quantile(full, 0.1)),
      ens_p90: round1(quantile(full, 0.9)),
      nws: nwsT,
      shift: round1(shift),
      observed: ext ? round1(ext.value) : null,
      now_obs: latest ? round1(latest.value) : null,
      expected: rest.length ? round1(mean(rest)) : null,
      kernel_sd: round1(sd),
    },
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10

export class WeatherModel {
  constructor(
    private readonly ensembles: OpenMeteoFeed,
    private readonly nws: NwsFeed,
    private readonly settings: () => Settings,
  ) {}

  /** The stations the universe needs, and whether one has a market on today's climate day. */
  wants(specs: WeatherSpec[], now: Date) {
    const points = new Map<string, EnsemblePoint>()
    const stations = new Map<string, { station: NwsStation; today: boolean }>()
    for (const s of specs) {
      points.set(s.station.id, s.station)
      const today = climateDay(now, s.station.stdOffset).day === s.day
      stations.set(s.station.id, { station: s.station, today: today || (stations.get(s.station.id)?.today ?? false) })
    }
    return { points, stations }
  }

  view(spec: WeatherSpec, now: Date): WeatherView | null {
    const fc = this.nws.forecast(spec.station.id)
    const forecast = fc ? ((spec.kind === "high" ? fc.highs[spec.day] : fc.lows[spec.day]) ?? null) : null
    const fresh = fc && now.getTime() - fc.at.getTime() < 12 * HOUR ? forecast : null
    const observed = this.nws.observed(spec.station.id, spec.day)
    return weatherView(spec, this.ensembles.get(spec.station.id), { forecast: fresh, observed }, this.settings().models.weather.min_kernel_sd, now)
  }

  price(spec: WeatherSpec, now: Date): FairValue | null {
    if (!this.settings().models.weather.enabled) return null
    const v = this.view(spec, now)
    return v ? { model: "weather", p_yes: Math.round(v.p * 10_000) / 10_000, confidence: v.confidence, inputs: v.inputs, at: now } : null
  }

  explain(spec: WeatherSpec, now: Date): string {
    const head = `${spec.station.city} ${spec.kind === "high" ? "high" : "low"} on ${spec.day} (settles on NWS ${spec.station.cli}, station ${spec.station.icao}), bracket ${spec.label}.`
    const v = this.view(spec, now)
    if (!v) return `${head} No forecast yet (or the day is over).`
    const i = v.inputs
    return [
      head,
      `Ensemble (${i.members} GFS+ECMWF members): mean ${i.ens_mean}°F, 10–90% ${i.ens_p10}–${i.ens_p90}°F.`,
      i.nws !== null ? `NWS forecast ${i.nws}°F (ensemble moved ${i.shift}°F toward it).` : "No NWS forecast for that date.",
      i.observed !== null ? `Observed so far today: ${spec.kind === "high" ? "high" : "low"} ${i.observed}°F (latest ${i.now_obs ?? "?"}°F).` : "",
      i.expected !== null ? `Expected ${spec.kind === "high" ? "high" : "low"} of the hours to come: ${i.expected}°F.` : "",
      `Model: Yes ${(v.p * 100).toFixed(1)}% (kernel ±${i.kernel_sd}°F, confidence ${v.confidence}).`,
    ]
      .filter(Boolean)
      .join(" ")
  }
}

export const isRainMarket = (series: string) => /^KXRAIN/.test(series)
