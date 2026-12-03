import type { Logger } from "@mb/engine-kit/log"
import { type Fetch, FeedStatus, num, parseJson, Schedule } from "./feed"

/**
 * Kraken's public REST API (no key): the spot price of the coins Kalshi's crypto level markets
 * settle on (CF Benchmarks' real-time indices track the big USD venues within a few dollars), every
 * 15 seconds in one request, and 5-minute candles per coin every 5 minutes for the volatility.
 */

/** Kalshi's asset code → Kraken's pair name in requests. */
export const KRAKEN_PAIRS: Record<string, string> = { BTC: "XBTUSD", ETH: "ETHUSD", SOL: "SOLUSD", XRP: "XRPUSD", DOGE: "XDGUSD" }

/** Kraken answers with its own result keys ("XXBTZUSD" for "XBTUSD"). */
const RESULT_KEYS: Record<string, string[]> = {
  XBTUSD: ["XXBTZUSD", "XBTUSD"],
  ETHUSD: ["XETHZUSD", "ETHUSD"],
  SOLUSD: ["SOLUSD"],
  XRPUSD: ["XXRPZUSD", "XRPUSD"],
  XDGUSD: ["XDGUSD", "XXDGZUSD"],
}

export const tickerUrl = (pairs: string[]) => `https://api.kraken.com/0/public/Ticker?pair=${pairs.join(",")}`
export const ohlcUrl = (pair: string, interval: 5 | 60 = 5) => `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${interval}`

type Raw = { error?: unknown[]; result?: Record<string, unknown> }

const resultOf = (body: unknown, what: string) => {
  const r = (body ?? {}) as Raw
  if (Array.isArray(r.error) && r.error.length) throw new Error(`Kraken ${what}: ${r.error.join("; ")}`)
  if (!r.result || typeof r.result !== "object") throw new Error(`Kraken ${what}: no result`)
  return r.result
}

const pick = (result: Record<string, unknown>, pair: string) => {
  for (const k of RESULT_KEYS[pair] ?? [pair]) if (k in result) return result[k]
  return undefined
}

/** Ticker answer → pair → the mid of the best bid and ask (the last trade when either is missing). */
export const parseTicker = (body: unknown, pairs: string[]): Record<string, number> => {
  const result = resultOf(body, "ticker")
  const out: Record<string, number> = {}
  for (const pair of pairs) {
    const t = pick(result, pair) as { a?: unknown[]; b?: unknown[]; c?: unknown[] } | undefined
    if (!t) continue
    const ask = num(t.a?.[0])
    const bid = num(t.b?.[0])
    const last = num(t.c?.[0])
    const p = ask !== null && bid !== null && ask > 0 && bid > 0 ? (ask + bid) / 2 : last
    if (p !== null && p > 0) out[pair] = p
  }
  return out
}

/** OHLC answer → closes, oldest first, with their times (epoch ms). */
export const parseOhlc = (body: unknown, pair: string): { t: number; close: number }[] => {
  const rows = pick(resultOf(body, "OHLC"), pair)
  if (!Array.isArray(rows)) throw new Error(`Kraken OHLC: no rows for ${pair}`)
  return (rows as unknown[][])
    .map((r) => ({ t: (num(r[0]) ?? 0) * 1000, close: num(r[4]) ?? NaN }))
    .filter((r) => r.t > 0 && r.close > 0)
}

export type Spot = { price: number; at: Date }

const MIN = 60_000

export class KrakenFeed {
  readonly status = new FeedStatus()
  private readonly schedule = new Schedule()
  private readonly spots = new Map<string, Spot>()
  private readonly bars = new Map<string, { at: Date; closes: number[] }>()
  private readonly hourly = new Map<string, { at: Date; closes: number[] }>()
  private assets: string[] = []

  constructor(
    private readonly request: Fetch,
    private readonly log: Logger,
  ) {}

  /** Kalshi asset codes (BTC, ETH…) the universe needs. */
  want(assets: string[]) {
    this.assets = assets.filter((a) => KRAKEN_PAIRS[a])
  }

  spot(asset: string): Spot | null {
    return this.spots.get(asset) ?? null
  }

  /** The last day of 5-minute closes, oldest first. */
  closes(asset: string): number[] {
    return this.bars.get(asset)?.closes ?? []
  }

  /** The last 30 days of hourly closes, oldest first. */
  hourlyCloses(asset: string): number[] {
    return this.hourly.get(asset)?.closes ?? []
  }

  async tick(now: Date) {
    if (!this.assets.length) return
    const t = now.getTime()
    let ran = false
    try {
      if (this.schedule.due("ticker", t)) {
        ran = true
        await this.schedule.run("ticker", t, 15_000, async () => {
          const pairs = this.assets.map((a) => KRAKEN_PAIRS[a]!)
          const { text } = await this.request(tickerUrl(pairs), { timeoutMs: 10_000, attempts: 2 })
          const prices = parseTicker(parseJson(text, "Kraken ticker"), pairs)
          for (const a of this.assets) {
            const p = prices[KRAKEN_PAIRS[a]!]
            if (p) this.spots.set(a, { price: p, at: now })
          }
        })
      }
      const due = this.assets.find((a) => this.schedule.due(`ohlc:${a}`, t))
      if (due) {
        ran = true
        await this.schedule.run(`ohlc:${due}`, t, 5 * MIN, async () => {
          const pair = KRAKEN_PAIRS[due]!
          const { text } = await this.request(ohlcUrl(pair), { timeoutMs: 15_000, attempts: 2 })
          const rows = parseOhlc(parseJson(text, "Kraken OHLC"), pair)
          // The last day; the newest candle is still forming, so it is left out.
          this.bars.set(due, { at: now, closes: rows.slice(-289, -1).map((r) => r.close) })
        })
      }
      const dueHourly = this.assets.find((a) => this.schedule.due(`ohlc60:${a}`, t))
      if (dueHourly && !due) {
        ran = true
        await this.schedule.run(`ohlc60:${dueHourly}`, t, 30 * MIN, async () => {
          const pair = KRAKEN_PAIRS[dueHourly]!
          const { text } = await this.request(ohlcUrl(pair, 60), { timeoutMs: 15_000, attempts: 2 })
          this.hourly.set(dueHourly, { at: now, closes: parseOhlc(parseJson(text, "Kraken OHLC"), pair).slice(0, -1).map((r) => r.close) })
        })
      }
      if (ran) this.status.ok(now, `${this.spots.size} spots`)
    } catch (error) {
      this.status.fail(error)
      this.log.warn("kraken request failed", { error })
    }
  }

  /** Loads data directly (tests). */
  set(asset: string, spot: Spot, closes?: number[], hourly?: number[]) {
    this.spots.set(asset, spot)
    if (closes) this.bars.set(asset, { at: spot.at, closes })
    if (hourly) this.hourly.set(asset, { at: spot.at, closes: hourly })
  }
}
