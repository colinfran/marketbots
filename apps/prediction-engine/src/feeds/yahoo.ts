import type { Logger } from "@mb/engine-kit/log"
import { type Fetch, FeedStatus, isNum, parseJson, Schedule } from "./feed"

/**
 * Yahoo Finance's chart API (unofficial, no key): 5-minute bars of the last two days for the
 * S&P 500 and Nasdaq-100 indices and the front-month natural gas and WTI futures. It wants a
 * browser-like User-Agent and `Accept: application/json` (without them it answers 429). Read every
 * minute while the instrument trades, every 15 minutes otherwise.
 */

export const YAHOO_HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  accept: "application/json",
}

export const chartUrl = (symbol: string) => `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=2d`

export type Chart = {
  symbol: string
  at: Date
  /** The latest price and its time. */
  price: number
  priceAt: Date
  /** 5-minute closes, oldest first, with their bar start times (epoch ms). */
  bars: { t: number; close: number }[]
  /** Today's regular session, when Yahoo gives it. */
  session: { start: Date; end: Date } | null
}

type Raw = { chart?: { result?: Raw[]; error?: unknown } } & Record<string, unknown>

export const parseChart = (body: unknown, at: Date): Chart => {
  const chart = (body as Raw)?.chart
  if (!chart) throw new Error("Yahoo chart: no chart")
  if (chart.error) throw new Error(`Yahoo chart: ${JSON.stringify(chart.error).slice(0, 120)}`)
  const r = chart.result?.[0] as Record<string, unknown> | undefined
  if (!r) throw new Error("Yahoo chart: no result")
  const meta = (r.meta ?? {}) as Record<string, unknown>
  const ts = (Array.isArray(r.timestamp) ? r.timestamp : []) as unknown[]
  const quote = (((r.indicators as Record<string, unknown> | undefined)?.quote as unknown[] | undefined)?.[0] ?? {}) as { close?: unknown[] }
  const closes = Array.isArray(quote.close) ? quote.close : []
  const bars: { t: number; close: number }[] = []
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]
    const c = closes[i]
    if (isNum(t) && isNum(c) && c > 0) bars.push({ t: t * 1000, close: c })
  }
  const price = isNum(meta.regularMarketPrice) ? meta.regularMarketPrice : bars.at(-1)?.close
  const priceTime = isNum(meta.regularMarketTime) ? meta.regularMarketTime * 1000 : (bars.at(-1)?.t ?? NaN)
  if (!isNum(price) || !Number.isFinite(priceTime)) throw new Error("Yahoo chart: no price")
  const reg = ((meta.currentTradingPeriod ?? {}) as Record<string, Record<string, unknown>>).regular
  const session = reg && isNum(reg.start) && isNum(reg.end) ? { start: new Date(reg.start * 1000), end: new Date(reg.end * 1000) } : null
  return { symbol: typeof meta.symbol === "string" ? meta.symbol : "", at, price, priceAt: new Date(priceTime), bars, session }
}

const MIN = 60_000

export class YahooFeed {
  readonly status = new FeedStatus()
  private readonly schedule = new Schedule()
  private readonly charts = new Map<string, Chart>()
  private symbols: string[] = []

  constructor(
    private readonly request: Fetch,
    private readonly log: Logger,
    /** Whether a symbol trades now (indices: the regular session; futures: nearly around the clock). */
    private readonly trading: (symbol: string, now: Date) => boolean,
  ) {}

  want(symbols: string[]) {
    this.symbols = symbols
  }

  chart(symbol: string): Chart | null {
    return this.charts.get(symbol) ?? null
  }

  async tick(now: Date) {
    const t = now.getTime()
    const due = this.symbols.find((s) => this.schedule.due(s, t))
    if (!due) return
    try {
      await this.schedule.run(due, t, this.trading(due, now) ? MIN : 15 * MIN, async () => {
        const { text } = await this.request(chartUrl(due), { headers: YAHOO_HEADERS, timeoutMs: 15_000, attempts: 2 })
        this.charts.set(due, parseChart(parseJson(text, "Yahoo chart"), now))
      })
      this.status.ok(now, `${this.charts.size} charts`)
    } catch (error) {
      this.status.fail(error)
      this.log.warn("yahoo chart failed", { symbol: due, error })
    }
  }

  /** Loads a chart directly (tests). */
  set(symbol: string, chart: Chart) {
    this.charts.set(symbol, chart)
  }
}
