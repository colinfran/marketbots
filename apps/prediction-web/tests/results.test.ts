import type { SettlementDoc } from "@mb/prediction-core/db"
import { describe, expect, it } from "vitest"
import { calibration, closeBooks, cumulativePnl, type FillInput, groupPnl, maxDrawdownPct, priceBuckets, scoreSources } from "@/lib/results"

const at = (h: number) => new Date(Date.UTC(2026, 11, 3, h))

const fill = (f: Partial<FillInput> & Pick<FillInput, "id" | "side" | "qty" | "price" | "at">): FillInput => ({
  symbol: "KXNFLGAME-26DEC03KCLAR-LAR",
  outcome: "yes",
  role: f.side === "buy" ? "entry" : "exit",
  decider: "core",
  decision_id: null,
  ...f,
})

const settlement = (s: Partial<SettlementDoc>): SettlementDoc => ({
  _id: "KXHIGHDEN-26DEC03-B72.5:no",
  symbol: "KXHIGHDEN-26DEC03-B72.5",
  outcome: "no",
  event_ticker: "KXHIGHDEN-26DEC03",
  category: "weather",
  title: "Denver high 72° to 73°",
  book: "core",
  model: "weather",
  result: "no",
  won: true,
  qty: 100,
  cost_usd: 70,
  fees_usd: 2,
  payout_usd: 100,
  pnl_usd: 28,
  settled_at: at(20),
  trading_day: "2026-12-03",
  cash_reconciled_at: null,
  ...s,
})

describe("closeBooks", () => {
  it("realizes a sale against the oldest contracts first, fees counted, and names who opened it", () => {
    const { fills, closed } = closeBooks(
      [
        fill({ id: "b1", side: "buy", qty: 100, price: 0.4, at: at(1), decision_id: "d1" }),
        fill({ id: "b2", side: "buy", qty: 100, price: 0.5, at: at(2), decision_id: "d2" }),
        fill({ id: "s1", side: "sell", qty: 150, price: 0.6, at: at(3), decider: "owner" }),
      ],
      [],
      { category: () => "sports", model: (id) => (id === "d2" ? "sports" : null) },
    )
    // 100 × (0.60 − 0.02 − 0.42) + 50 × (0.60 − 0.02 − 0.52) = 16 + 3
    expect(fills.find((f) => f.id === "s1")?.realized_pnl).toBe(19)
    expect(fills.filter((f) => f.side === "buy").every((f) => f.realized_pnl === null)).toBe(true)
    expect(closed).toHaveLength(1)
    expect(closed[0]).toMatchObject({ how: "sale", qty: 150, exit_price: 0.6, pnl_usd: 19, book: "core", model: "sports", category: "sports" })
    expect(closed[0].entry_price).toBeCloseTo((100 * 0.4 + 50 * 0.5) / 150)
  })

  it("books a settlement as the engine did and keeps its result", () => {
    const { closed } = closeBooks([], [settlement({}), settlement({ _id: "x:yes", symbol: "x", outcome: "yes", won: false, result: "no", cost_usd: 30, fees_usd: 1, payout_usd: 0, pnl_usd: -31, settled_at: at(21) })])
    expect(closed.map((c) => [c.how, c.won, c.exit_price, c.pnl_usd])).toEqual([
      ["settlement", false, 0, -31],
      ["settlement", true, 1, 28],
    ])
    expect(closed[1].entry_price).toBeCloseTo(0.7)
    expect(closed[1].return_pct).toBeCloseTo(38.89, 1)
  })

  it("treats a voided market as neither won nor lost", () => {
    const { closed } = closeBooks([], [settlement({ result: "void", won: false, pnl_usd: -2 })])
    expect(closed[0]).toMatchObject({ result: "void", won: null, exit_price: 0.7 })
  })
})

describe("grouping and buckets", () => {
  const { closed } = closeBooks(
    [fill({ id: "b", side: "buy", qty: 10, price: 0.3, at: at(1) }), fill({ id: "s", side: "sell", qty: 10, price: 0.2, at: at(2) })],
    [settlement({})],
    { category: () => "sports" },
  )

  it("adds P&L up by key, the biggest winner first", () => {
    expect(groupPnl(closed, (c) => c.category)).toEqual([
      { key: "weather", n: 1, wins: 1, losses: 0, pnl: 28, contracts: 100 },
      { key: "sports", n: 1, wins: 0, losses: 1, pnl: -1.4, contracts: 10 },
    ])
  })

  it("buckets closed positions by the price paid", () => {
    expect(priceBuckets(closed).map((b) => [b.label, b.n, b.pnl])).toEqual([
      ["30–40¢", 1, -1.4],
      ["70–80¢", 1, 28],
    ])
  })

  it("runs a cumulative total from $0, oldest first", () => {
    expect(cumulativePnl(closed).map((p) => p.cum)).toEqual([0, -1.4, 26.6])
  })

  it("measures the deepest fall below the running peak", () => {
    const stats = [
      { trading_day: "2026-12-02", end_equity: 11_000 },
      { trading_day: "2026-12-03", end_equity: 9_900 },
      { trading_day: "2026-12-04", end_equity: 10_500 },
    ]
    expect(maxDrawdownPct(stats, 10_000)).toBeCloseTo(-10)
    expect(maxDrawdownPct([], 10_000)).toBe(0)
  })
})

describe("the forecast ledger", () => {
  const f = (source: "sports" | "agent" | "levels", p: number, market: number, yes: boolean, h: number) => ({
    source,
    p_yes: p,
    market_p_yes: market,
    result: (yes ? "yes" : "no") as "yes" | "no",
    brier: (p - (yes ? 1 : 0)) ** 2,
    market_brier: (market - (yes ? 1 : 0)) ** 2,
    resolved_at: at(h),
  })
  const forecasts = [
    f("sports", 0.7, 0.6, true, 1),
    f("sports", 0.3, 0.4, false, 2),
    f("agent", 0.8, 0.5, false, 3),
    { source: "agent" as const, p_yes: 0.5, market_p_yes: 0.5, result: null, brier: null, market_brier: null, resolved_at: null },
    { source: "agent" as const, p_yes: 0.5, market_p_yes: 0.5, result: "void" as const, brier: null, market_brier: null, resolved_at: at(4) },
  ]

  it("scores each source against the market, leaving out open and voided forecasts", () => {
    const { rows, all } = scoreSources(forecasts, 200)
    const sports = rows.find((r) => r.source === "sports")!
    expect(sports.n).toBe(2)
    expect(sports.brier).toBeCloseTo(0.09)
    expect(sports.marketBrier).toBeCloseTo(0.16)
    expect(sports.skill).toBeCloseTo(1 - 0.18 / 0.32)
    const agent = rows.find((r) => r.source === "agent")!
    expect(agent.n).toBe(1)
    expect(agent.skill).toBeCloseTo(1 - 0.64 / 0.25)
    expect(all?.n).toBe(3)
  })

  it("gives a model that forecasts several categories a row per category, as its skill gate judges it", () => {
    const levels = (category: "crypto" | "financials", p: number, yes: boolean, h: number) => ({ ...f("levels", p, 0.5, yes, h), category })
    const { rows } = scoreSources([...forecasts.map((x) => ({ ...x, category: "sports" as const })), levels("crypto", 0.8, true, 5), levels("crypto", 0.3, false, 6), levels("financials", 0.4, false, 7)], 200)
    expect(rows.filter((r) => r.source === "levels").map((r) => [r.category, r.split, r.n])).toEqual([
      ["crypto", true, 2],
      ["financials", true, 1],
    ])
    expect(rows.find((r) => r.source === "sports")).toMatchObject({ category: "sports", split: false, n: 2 })
  })

  it("judges the recent window on the newest forecasts", () => {
    const { rows } = scoreSources(forecasts, 1)
    expect(rows.find((r) => r.source === "sports")?.recentSkill).toBeCloseTo(1 - 0.09 / 0.16)
  })

  it("buckets stated probabilities against how often Yes happened, for the bot and the market", () => {
    const c = calibration(forecasts)
    expect(c.n).toBe(3)
    expect(c.bot.map((b) => [b.bucket, b.n, b.yesRate])).toEqual([
      [3, 1, 0],
      [7, 1, 1],
      [8, 1, 0],
    ])
    expect(c.market.map((b) => [b.bucket, b.n])).toEqual([
      [4, 1],
      [5, 1],
      [6, 1],
    ])
  })
})
