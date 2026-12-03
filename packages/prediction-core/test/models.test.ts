import { describe, expect, it } from "vitest"
import {
  aboveProb,
  americanToProb,
  bestEdge,
  brier,
  brierSkill,
  calibrationCell,
  type CalibrationTable,
  coverProb,
  devig,
  ensembleBracketProb,
  holdEdge,
  kellyFraction,
  normalCdf,
  overProb,
  rangeProb,
  realizedVol,
  sizeContracts,
  winProbFromSpread,
} from "../src/models"

describe("normalCdf", () => {
  it("matches known values", () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6)
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 3)
    expect(normalCdf(-1)).toBeCloseTo(0.1587, 3)
  })
})

describe("sportsbook odds", () => {
  it("turns American odds into implied probabilities and removes the vig", () => {
    expect(americanToProb(-150)).toBeCloseTo(0.6, 6)
    expect(americanToProb(130)).toBeCloseTo(100 / 230, 6)
    expect(americanToProb(50)).toBeNull()
    const fair = devig([americanToProb(-150)!, americanToProb(130)!])!
    expect(fair[0]! + fair[1]!).toBeCloseTo(1, 9)
    expect(fair[0]).toBeCloseTo(0.6 / (0.6 + 100 / 230), 9)
  })

  it("refuses an implausible book", () => {
    expect(devig([0.9, 0.9])).toBeNull()
    expect(devig([0.5])).toBeNull()
  })

  it("prices spreads and totals around the book's line", () => {
    // KC -1.5: expected margin +1.5. Covering -1.5 is about even; a bigger line is less likely.
    expect(coverProb(-1.5, 1.5, 13.5)).toBeCloseTo(0.5, 6)
    expect(coverProb(-1.5, 7.5, 13.5)).toBeLessThan(0.4)
    expect(overProb(42.5, 42.5, 13.5)).toBeCloseTo(0.5, 6)
    expect(overProb(42.5, 35.5, 13.5)).toBeGreaterThan(0.65)
    expect(winProbFromSpread(-1.5, 13.5)).toBeCloseTo(0.544, 2)
    expect(winProbFromSpread(3, 13.5)).toBeLessThan(0.5)
  })
})

describe("ensembleBracketProb", () => {
  const members = Array.from({ length: 40 }, (_, i) => 70 + (i % 5) - 2) // 68..72, centred on 70

  it("gives most weight to brackets around the ensemble", () => {
    const mid = ensembleBracketProb(members, 69.5, 71.5, { kernelSd: 1 })!
    const tail = ensembleBracketProb(members, 75.5, null, { kernelSd: 1 })!
    expect(mid).toBeGreaterThan(0.3)
    expect(tail).toBeLessThan(0.05)
  })

  it("sums to one over a partition of brackets", () => {
    const edges = [null, 66.5, 68.5, 70.5, 72.5, 74.5, null] as const
    let total = 0
    for (let i = 0; i < edges.length - 1; i++) total += ensembleBracketProb(members, edges[i] ?? null, edges[i + 1] ?? null, { kernelSd: 1.5 })!
    expect(total).toBeCloseTo(1, 2)
  })

  it("shifts with the recentring and needs enough members", () => {
    const base = ensembleBracketProb(members, 72.5, null, { kernelSd: 1 })!
    const warmer = ensembleBracketProb(members, 72.5, null, { kernelSd: 1, shift: 2 })!
    expect(warmer).toBeGreaterThan(base)
    expect(ensembleBracketProb([70, 71], 69.5, 71.5)).toBeNull()
  })
})

describe("price levels", () => {
  it("prices an above-strike digital with a lognormal", () => {
    expect(aboveProb(100, 100, 0.5, 1 / 365)).toBeCloseTo(0.5, 1)
    expect(aboveProb(100, 95, 0.5, 1 / 365)).toBeGreaterThan(0.9)
    expect(aboveProb(100, 105, 0.5, 1 / 365)).toBeLessThan(0.1)
    expect(aboveProb(100, 105, 0.5, 0)).toBeCloseTo(0.001, 6)
  })

  it("prices a range as the difference of two digitals", () => {
    const r = rangeProb(100, 99, 101, 0.5, 1 / 365)
    expect(r).toBeCloseTo(aboveProb(100, 99, 0.5, 1 / 365) - aboveProb(100, 101, 0.5, 1 / 365), 6)
  })

  it("annualizes realized volatility", () => {
    // Alternating ±1% every 5 minutes: daily-ish σ of a log return ≈ 0.01.
    const closes = [100]
    for (let i = 0; i < 100; i++) closes.push(closes[i]! * (i % 2 ? 1.01 : 0.99))
    const vol = realizedVol(closes, 300)!
    expect(vol).toBeGreaterThan(1)
    expect(realizedVol([100, 101], 300)).toBeNull()
  })
})

describe("edge and sizing", () => {
  const q = { yes_bid: 0.46, yes_ask: 0.47 }

  it("finds the better side after the fee", () => {
    expect(bestEdge(0.55, q)).toEqual({ outcome: "yes", price: 0.47, edge: expect.closeTo(0.06, 6) })
    expect(bestEdge(0.4, q)).toEqual({ outcome: "no", price: 0.54, edge: expect.closeTo(0.04, 6) })
    expect(bestEdge(0.5, { yes_bid: null, yes_ask: null })).toBeNull()
  })

  it("says when holding beats selling", () => {
    expect(holdEdge(0.55, "yes", q)).toBeCloseTo(0.55 - (0.46 - 0.02), 6)
    expect(holdEdge(0.3, "yes", q)).toBeLessThan(0)
  })

  it("sizes by fractional Kelly within the caps, in whole contracts", () => {
    expect(kellyFraction(0.6, 0.47)).toBeCloseTo((0.6 - 0.49) / 0.51, 6)
    expect(kellyFraction(0.45, 0.47)).toBe(0)
    const s = sizeContracts({ p: 0.6, price: 0.47, equity: 10_000, kelly: 0.5, capsUsd: [1_000] })
    expect(s.qty).toBe(Math.floor(Math.min(10_000 * 0.5 * ((0.6 - 0.49) / 0.51), 1_000) / 0.49))
    expect(sizeContracts({ p: 0.6, price: 0.47, equity: 10_000, kelly: 0.5, capsUsd: [100] }).qty).toBe(204)
  })
})

describe("scoring", () => {
  it("scores forecasts and skill against the market", () => {
    expect(brier(0.8, true)).toBeCloseTo(0.04, 9)
    expect(brier(0.8, false)).toBeCloseTo(0.64, 9)
    expect(brierSkill([{ bot: 0.1, market: 0.2 }])).toBeCloseTo(0.5, 9)
    expect(brierSkill([])).toBeNull()
  })

  it("looks up the calibration cell, falling back to all categories", () => {
    const cell = (n: number, yes: number) => ({ n, yes_rate: yes, ev_buy_yes: 0, ev_buy_no: 0 })
    const t: CalibrationTable = {
      built_at: "2026-12-02",
      markets: 10,
      cells: { all: { "24": Array.from({ length: 10 }, () => cell(500, 0.5)) }, sports: { "24": Array.from({ length: 10 }, () => cell(10, 0.9)) } },
    }
    expect(calibrationCell(t, "sports", 20, 0.55)?.yes_rate).toBe(0.5)
    expect(calibrationCell(null, "sports", 20, 0.55)).toBeNull()
  })
})
