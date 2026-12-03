import type { AccountSnapshot, ChartBars } from "@mb/prediction-core/db"
import type { KalshiCandle } from "@mb/prediction-core/kalshi"
import { beforeEach, describe, expect, it } from "vitest"
import { recordDailyStats } from "../../src/bot/daily-stats"
import { settleHeld } from "../../src/bot/settlement"
import { ACCOUNT_KEY, chartTickers, heldPositions, refreshCharts, refreshHistory, writeAccountSnapshot } from "../../src/bot/site-data"
import { fakeBroker, type FakeBroker } from "../helpers/broker"
import { eventsOf, makeWorld, type World } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { marketDoc, OTHER, plan, position, TICKER } from "../helpers/factories"

const db = useTestDb()
let w: World
let broker: FakeBroker

beforeEach(async () => {
  broker = fakeBroker()
  w = await makeWorld(db.col, { broker })
  await w.market(TICKER, { bid: 0.45, ask: 0.47 })
  await w.market(OTHER, { bid: 0.51, ask: 0.53 })
})

describe("held positions", () => {
  it("joins Alpaca's positions with the market, the plan and the bid of the side held", () => {
    const m = marketDoc(TICKER, { bid: 0.45, ask: 0.47 })
    const held = heldPositions([position(TICKER, "no", 100, 0.5), position("KXGONE-1-X", "yes", 10, 0.2)], [plan(TICKER, "no", { book: "agent", probability: 0.62, thesis: "Injury." })], (s) => (s === TICKER ? m : null), () => null)
    expect(held[0]).toEqual({
      symbol: TICKER,
      outcome: "no",
      qty: 100,
      avg_price: 0.5,
      cost_usd: 50,
      // The No bid: 1 − the Yes ask.
      mark: 0.53,
      value_usd: 53,
      unrealized_usd: -1,
      payout_usd: 100,
      title: "SEA wins",
      event_ticker: "KXNFLGAME-26DEC07DALSEA",
      category: "sports",
      close_time: m.close_time.toISOString(),
      book: "agent",
      probability: 0.62,
      thesis: "Injury.",
    })
    expect(held[1]).toMatchObject({ symbol: "KXGONE-1-X", title: "KXGONE-1-X", category: "other", book: null, mark: 0.2 })
  })

  it("writes the account snapshot with `held` filled, Alpaca's strings kept", async () => {
    await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "x" })
    const snap = await writeAccountSnapshot(w.ctx, await broker.client.getAccount(), await broker.client.getPositions())
    const cached = (await db.col.cache.findOne({ _id: ACCOUNT_KEY }))!.data as AccountSnapshot
    expect(cached.held).toEqual(snap.held)
    expect(cached.held[0]).toMatchObject({ symbol: TICKER, outcome: "yes", qty: 2_040, mark: 0.45, payout_usd: 2_040, book: "core", probability: 0.6 })
    expect(typeof cached.account.equity).toBe("string")
    expect(cached.positions[0]).toMatchObject({ asset_class: "event_contract", event_outcome: "yes" })
  })
})

describe("history and charts", () => {
  it("copies Alpaca's equity history per range", async () => {
    const h = { timestamp: [1, 2], equity: [10_000, 10_050], profit_loss: [0, 50], profit_loss_pct: [0, 0.005], base_value: 10_000, timeframe: "5Min" }
    broker.history.set("1D", h)
    await refreshHistory(w.ctx, ["1D"])
    expect((await db.col.cache.findOne({ _id: "alpaca:history:1D" }))!.data).toEqual(h)
  })

  it("builds held and recently traded markets' charts from Kalshi's candles", async () => {
    const now = Math.floor(Date.now() / 1000)
    const c = (ago: number, bid: string, ask: string): KalshiCandle => ({ end_period_ts: now - ago, volume_fp: "10.00", yes_bid: { close_dollars: bid }, yes_ask: { close_dollars: ask }, price: { close_dollars: ask } })
    w.kalshi.candleData.set(TICKER, [c(7_200, "0.4400", "0.4600"), c(3_600, "0.0000", "1.0000"), c(60, "0.4500", "0.4700")])
    await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "x" })
    const tickers = await chartTickers(w.ctx, [OTHER])
    expect(tickers).toEqual([OTHER, TICKER])
    expect(await refreshCharts(w.ctx, tickers)).toBe(2)
    const chart = (await db.col.cache.findOne({ _id: `chart:${TICKER}` }))!.data as ChartBars
    // A candle with no two-sided book falls back to its last price (none here: dropped).
    expect(chart.ranges["1D"]).toEqual([
      { t: (now - 7_200) * 1000, p: 0.45, v: 10 },
      { t: (now - 60) * 1000, p: 0.46, v: 10 },
    ])
    expect(Object.keys(chart.ranges)).toEqual(["1D", "1W", "ALL"])
  })
})

describe("the day's record", () => {
  it("records equity, fills, settlements won and lost, fees and P&L by category and book", async () => {
    await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "x" })
    await w.exec.enter({ symbol: OTHER, outcome: "yes", probability: 0.6, decider: "agent", conviction: 5, thesis: "x" })
    w.move(OTHER, 0.6, 0.61)
    await w.exec.exit({ symbol: OTHER, outcome: "yes", reason: "closed by the owner", decider: "owner" })
    w.kalshi.settle(TICKER, "no")
    await settleHeld(w.ctx, [])
    const { marketDay } = await import("@mb/prediction-core/time")
    const day = marketDay()
    const doc = await recordDailyStats(w.ctx, day, { start: 10_000, end: 9_100 })
    expect(doc).toMatchObject({ _id: day, start_equity: 10_000, end_equity: 9_100, pnl: -900, pnl_pct: -9, total_return_pct: -9, orders_filled: 3, buys: 2, sells: 1, settled: 1, won: 0, lost: 1 })
    expect(doc.by_category.sports!.settled).toBe(1)
    expect(doc.by_book.core).toMatchObject({ settled: 1, won: 0, pnl: -999.6 })
    expect(doc.by_book.agent!.pnl).toBeGreaterThan(0)
    expect(doc.worst).toMatchObject({ symbol: TICKER, pnl: -999.6 })
    expect(doc.best!.symbol).toBe(OTHER)
    expect(doc.realized_pnl).toBeCloseTo(doc.by_book.agent!.pnl - 999.6, 2)
    expect(eventsOf(w.events, "daily.stats")).toEqual([{ day, pnl: -900, pnl_pct: -9, settled: 1, won: 0 }])
    expect(await db.col.dailyStats.countDocuments()).toBe(1)
  })
})
