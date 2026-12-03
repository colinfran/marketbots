import { crossingId, crossingMeta, metricSource, type MetricRule, type MetricWatcher } from "@mb/wire/metrics"
import { PollingSource } from "@mb/wire/poller"
import { entityKey } from "@mb/prediction-core/markets"
import { CITIES, type City } from "../tables/places"
import type { RawItem, SourceContext, SourceSpec } from "../types"
import { trackedWith } from "./common"

/**
 * Weather for the cities of Kalshi's temperature and rain markets:
 *
 *   nws:alerts        NWS active alerts at each tracked city's settlement station (api.weather.gov,
 *                     keyless; one city per tick, round-robin): advisories, watches and warnings,
 *                     tagged with the city, severity from NWS's own rating
 *   nws:forecasts     a city's forecast high or low for a day moving 2°F or more within 12 hours,
 *                     from the weather model's own readings (CatalogDeps.forecasts; off without them)
 *   nhc:atlantic, nhc:pacific   the National Hurricane Center's RSS (in the catalog)
 */

const NWS = "https://api.weather.gov"

type NwsAlert = {
  id?: string
  properties?: {
    id?: string
    "@id"?: string
    status?: string
    messageType?: string
    event?: string
    headline?: string
    description?: string
    severity?: string
    sent?: string
    onset?: string
    ends?: string | null
    areaDesc?: string
    senderName?: string
  }
}

const SEVERITY_BASE: Record<string, number> = { Extreme: 85, Severe: 70, Moderate: 55, Minor: 35 }

export const cityKey = (c: City) => entityKey("city", c.code)

/** Active alerts at one city's point → items tagged with the city (tests and cancellations left out). */
export const nwsAlertItems = (body: unknown, city: Pick<City, "code" | "names">): RawItem[] =>
  ((body as { features?: NwsAlert[] }).features ?? []).flatMap((f) => {
    const p = f.properties ?? {}
    if (p.status !== "Actual" || p.messageType === "Cancel" || !p.event) return []
    const sent = p.sent ? new Date(p.sent) : null
    const key = entityKey("city", city.code)
    return [
      {
        sourceId: `${p.id ?? f.id}|${key}`,
        title: `${city.names[0]}: ${p.headline ?? p.event}`,
        summary: p.description ? p.description.replace(/\s+/g, " ").slice(0, 600) : null,
        url: p["@id"] ?? f.id ?? null,
        publishedAt: sent && Number.isFinite(sent.getTime()) ? sent : null,
        symbols: [key],
        category: "weather_alert" as const,
        tier: 1 as const,
        polarity: 0 as const,
        baseSeverity: SEVERITY_BASE[p.severity ?? ""] ?? 40,
        meta: { event: p.event, severity: p.severity ?? null, onset: p.onset ?? null, ends: p.ends ?? null, area: (p.areaDesc ?? "").slice(0, 200) || null, office: p.senderName ?? null },
      },
    ]
  })

/** The settlement cities the wire tracks (a weather market names them). */
const trackedCities = (ctx: Pick<SourceContext, "symbols">) => {
  const keys = new Set(trackedWith(ctx, "city:"))
  return CITIES.filter((c) => keys.has(cityKey(c)))
}

export const NWS_ALERTS_SOURCE: SourceSpec = {
  id: "nws:alerts",
  kind: "custom",
  url: `${NWS}/alerts/active?point=<lat>,<lon>`,
  interval_s: 60,
  tier: 1,
  wire_kind: "news",
  category_hint: "weather_alert",
  default_enabled: true,
  note: "NWS active alerts at the settlement station of each tracked weather city (one city a minute, round-robin)",
  create: (spec, ctx) => {
    let i = 0
    return new PollingSource(spec, ctx, async () => {
      const cities = trackedCities(ctx)
      if (!cities.length) return []
      const city = cities[i++ % cities.length]
      const body = await ctx.fetch.json(`${NWS}/alerts/active?point=${city.lat},${city.lon}`, { headers: { accept: "application/geo+json" }, conditional: false })
      return body === null ? null : nwsAlertItems(body, city)
    })
  },
}

/** A model's forecast for one city and day, as main.ts hands them over (CatalogDeps.forecasts). */
export type ForecastReading = {
  /** The city's entity key (`city:den`). */
  city: string
  /** The local calendar day the forecast is for (YYYY-MM-DD). */
  day: string
  kind: "high" | "low"
  value_f: number
  /** Where the number comes from ("NWS", "ensemble mean"). */
  source: string
}

const FORECAST_RULE: MetricRule = { id: "forecast", kind: "change", windowMin: 12 * 60, points: 2 }

const cityLabel = (key: string) => CITIES.find((c) => cityKey(c) === key)?.names[0] ?? key.replace(/^city:/, "")

/** Readings → items for the forecasts that moved 2°F or more within 12 hours. */
export const forecastItems = (readings: ForecastReading[], w: Pick<MetricWatcher, "observe">, now: Date): RawItem[] =>
  readings.flatMap((r) =>
    w.observe(`${r.city}|${r.day}|${r.kind}|${r.source}`, r.value_f, now.getTime(), [FORECAST_RULE]).map((c) => ({
      sourceId: crossingId(c),
      title: `${cityLabel(r.city)} forecast ${r.kind} for ${r.day} now ${Math.round(c.value)}°F, was ${Math.round(c.ref!)}°F (${r.source})`,
      symbols: [r.city],
      category: "forecast_change" as const,
      tier: 1 as const,
      polarity: 0 as const,
      meta: { ...crossingMeta(c), day: r.day, kind: r.kind, source: r.source },
    })),
  )

export const forecastSpec = (readings: () => ForecastReading[]): SourceSpec => ({
  id: "nws:forecasts",
  kind: "custom",
  interval_s: 600,
  tier: 1,
  wire_kind: "news",
  category_hint: "forecast_change",
  default_enabled: true,
  note: "The weather model's forecast highs and lows per tracked city and day: a move of 2°F within 12 hours",
  create: (spec, ctx) => metricSource(spec, ctx, (w) => async () => forecastItems(readings(), w, ctx.now()), { historyMs: 13 * 3_600_000 }),
})

/** The National Hurricane Center's basin feeds (RSS; an item per advisory while a storm is active). */
export const NHC_FEEDS: [string, string][] = [
  ["nhc:atlantic", "https://www.nhc.noaa.gov/index-at.xml"],
  ["nhc:pacific", "https://www.nhc.noaa.gov/index-ep.xml"],
]
