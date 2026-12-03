import { readFileSync } from "node:fs"
import type { KalshiMarket } from "@mb/prediction-core/kalshi"
import type { MarketDoc } from "@mb/prediction-core/markets"
import { DEFAULT_SETTINGS, type Settings } from "@mb/prediction-core/settings"
import type { Fetch } from "../../src/feeds/feed"

/** Real payloads captured 2026-12-03 (UTC) from the public APIs, trimmed. */
export const fixtureText = (name: string) => readFileSync(new URL(`../fixtures/feeds/${name}`, import.meta.url), "utf8")
export const fixture = <T = unknown>(name: string): T => JSON.parse(fixtureText(name)) as T

/** Kalshi's open markets for the models' tests (from the 12-02 snapshot). */
export const kalshiMarkets = () => fixture<KalshiMarket[]>("kalshi-model-markets.json")

const n = (s: string | undefined) => (s === undefined || s === "" ? null : Number(s))

/** A Kalshi market as a universe document (what the trading core's universe stores). */
export const marketDoc = (k: KalshiMarket, over: Partial<MarketDoc> = {}): MarketDoc => ({
  _id: k.ticker,
  event_ticker: k.event_ticker,
  series_ticker: k.event_ticker.split("-")[0]!,
  category: "other",
  tags: [],
  title: k.title,
  yes_sub_title: k.yes_sub_title ?? null,
  no_sub_title: k.no_sub_title ?? null,
  event_title: null,
  rules: k.rules_primary ?? null,
  open_time: null,
  close_time: new Date(k.close_time),
  occurs_at: k.occurrence_datetime ? new Date(k.occurrence_datetime) : null,
  status: k.status,
  can_close_early: Boolean(k.can_close_early),
  yes_bid: n(k.yes_bid_dollars),
  yes_ask: n(k.yes_ask_dollars),
  yes_bid_size: null,
  yes_ask_size: null,
  last: n(k.last_price_dollars),
  previous: null,
  volume_24h: n(k.volume_24h_fp) ?? 0,
  open_interest: 0,
  entities: [],
  tradable: true,
  reason: null,
  fair: null,
  edge: null,
  result: null,
  quote_at: null,
  updated_at: new Date(),
  expires_at: new Date(),
  ...over,
})

export const market = (ticker: string, over: Partial<MarketDoc> = {}) => {
  const k = kalshiMarkets().find((x) => x.ticker === ticker)
  if (!k) throw new Error(`no fixture market ${ticker}`)
  return marketDoc(k, over)
}

export const marketsOf = (eventTicker: string) => kalshiMarkets().filter((k) => k.event_ticker === eventTicker).map((k) => marketDoc(k))

export const settingsWith = (patch: (s: Settings) => void = () => {}): Settings => {
  const s = structuredClone(DEFAULT_SETTINGS)
  patch(s)
  return s
}

/** A fake request function: the first route whose pattern matches answers (a string body, or an error to throw). */
export type Route = readonly [RegExp, string | Error | ((url: string) => string), Readonly<Record<string, string>>?]

export const fakeFetch = (routes: readonly Route[]) => {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const request: Fetch = async (url, opts) => {
    calls.push({ url, headers: opts?.headers ?? {} })
    const route = routes.find(([re]) => re.test(url))
    if (!route) throw new Error(`no route for ${url}`)
    const [, body, headers] = route
    if (body instanceof Error) throw body
    return { status: 200, text: typeof body === "function" ? body(url) : body, headers: new Headers(headers ?? {}) }
  }
  return { request, calls }
}
