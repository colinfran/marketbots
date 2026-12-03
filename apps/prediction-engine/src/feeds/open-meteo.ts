import type { Logger } from "@mb/engine-kit/log"
import { type Fetch, FeedStatus, isNum, parseJson, Schedule } from "./feed"

/**
 * Open-Meteo's ensemble API (free, no key): hourly 2 m temperature from GFS's 31 members and
 * ECMWF's 51 (82 forecasts), in °F, for each weather station a market needs. Hourly values let
 * the weather model take the day's high or low over the hours still to come, on the station's
 * climate day (local standard time, as the NWS climate reports keep it). Read hourly per station.
 */

export type EnsemblePoint = { lat: number; lon: number; /** A fixed-offset zone ("Etc/GMT+5"): the climate day ignores DST. */ tz: string }

export type Ensemble = {
  /** When it was read. */
  at: Date
  /** Hour starts, epoch ms. */
  times: number[]
  /** members[i][h]: member i's temperature at times[h], °F (NaN where missing). */
  members: number[][]
  /** Model names per member, in order ("ncep_gefs_seamless", "ecmwf_ifs025_ensemble"). */
  models: string[]
}

export const ENSEMBLE_MODELS = "gfs_seamless,ecmwf_ifs025"

export const openMeteoUrl = (p: EnsemblePoint, days = 3) =>
  `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${p.lat}&longitude=${p.lon}&hourly=temperature_2m&temperature_unit=fahrenheit&timezone=${encodeURIComponent(p.tz)}&models=${ENSEMBLE_MODELS}&forecast_days=${days}`

type Raw = { utc_offset_seconds?: number; hourly?: Record<string, unknown[]> }

/** "2026-12-03T00:00" at a UTC offset (seconds) → epoch ms. */
const localToEpoch = (s: string, offsetSec: number) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(s)
  if (!m) return NaN
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) - offsetSec * 1000
}

export const parseEnsemble = (body: unknown, at: Date): Ensemble => {
  const raw = (body ?? {}) as Raw
  const hourly = raw.hourly
  if (!hourly || !Array.isArray(hourly.time)) throw new Error("Open-Meteo: no hourly data")
  const offset = isNum(raw.utc_offset_seconds) ? raw.utc_offset_seconds : 0
  const times = (hourly.time as string[]).map((t) => localToEpoch(String(t), offset))
  const members: number[][] = []
  const models: string[] = []
  for (const [key, values] of Object.entries(hourly)) {
    const m = /^temperature_2m(?:_member\d+)?_(.+)$/.exec(key)
    if (!m || !Array.isArray(values)) continue
    members.push(values.map((v) => (isNum(v) ? v : NaN)))
    models.push(m[1]!)
  }
  if (members.length < 5) throw new Error(`Open-Meteo: only ${members.length} members`)
  return { at, times, members, models }
}

const HOUR = 3_600_000
const PER_TICK = 2

export class OpenMeteoFeed {
  readonly status = new FeedStatus()
  private readonly schedule = new Schedule()
  private readonly data = new Map<string, Ensemble>()
  private wanted = new Map<string, EnsemblePoint>()

  constructor(
    private readonly request: Fetch,
    private readonly log: Logger,
  ) {}

  want(points: Map<string, EnsemblePoint>) {
    this.wanted = points
    for (const id of [...this.data.keys()]) if (!points.has(id)) this.data.delete(id)
  }

  get(id: string): Ensemble | null {
    return this.data.get(id) ?? null
  }

  async tick(now: Date) {
    const t = now.getTime()
    const due = [...this.wanted.keys()].filter((id) => this.schedule.due(id, t)).sort((a, b) => this.schedule.overdue(b, t) - this.schedule.overdue(a, t))
    for (const id of due.slice(0, PER_TICK)) {
      const point = this.wanted.get(id)!
      try {
        await this.schedule.run(id, t, HOUR, async () => {
          const { text } = await this.request(openMeteoUrl(point), { timeoutMs: 30_000 })
          this.data.set(id, parseEnsemble(parseJson(text, "Open-Meteo"), now))
        })
        this.status.ok(now, `${this.data.size} stations`)
      } catch (error) {
        this.status.fail(error)
        this.log.warn("open-meteo ensemble failed", { station: id, error })
      }
    }
  }

  /** Loads a station's ensemble directly (tests). */
  set(id: string, e: Ensemble) {
    this.data.set(id, e)
  }
}
