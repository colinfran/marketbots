import { DEFAULT_SETTINGS } from "@mb/prediction-core/settings"
import { describe, expect, it } from "vitest"
import { recordForecast, resolveForecasts, skillGate, sourceSkill } from "../../src/bot/ledger"
import { useTestDb } from "../helpers/db"
import { TICKER } from "../helpers/factories"

const db = useTestDb()

const forecast = (symbol: string, p_yes: number, market_p_yes: number | null, source: "sports" | "agent" = "sports") =>
  recordForecast(db.col, { symbol, event_ticker: "KXNFLGAME-26DEC07DALSEA", category: "sports", source, decision_id: null, p_yes, market_p_yes, close_time: new Date() })

describe("the forecast ledger", () => {
  it("scores each open forecast on a market against the market's price when it resolves", async () => {
    await forecast(TICKER, 0.7, 0.5)
    await forecast(TICKER, 0.6, null)
    await forecast("KXOTHER-26DEC07-X", 0.2, 0.3)
    expect(await resolveForecasts(db.col, TICKER, "yes")).toBe(2)
    const rows = await db.col.forecasts.find({ symbol: TICKER }).sort({ p_yes: -1 }).toArray()
    expect(rows.map((r) => [r.result, r.brier, r.market_brier])).toEqual([
      ["yes", 0.09, 0.25],
      ["yes", 0.16, null],
    ])
    expect(await resolveForecasts(db.col, TICKER, "yes")).toBe(0)
    expect(await db.col.forecasts.findOne({ symbol: "KXOTHER-26DEC07-X" })).toMatchObject({ result: null })
  })

  it("a void market keeps both scores null", async () => {
    await forecast(TICKER, 0.7, 0.5)
    await resolveForecasts(db.col, TICKER, "void")
    expect(await db.col.forecasts.findOne({})).toMatchObject({ result: "void", brier: null, market_brier: null })
  })

  it("clamps a probability into 0–1", async () => {
    expect((await forecast(TICKER, 1.2, 0.5)).p_yes).toBe(1)
  })

  it("measures a source's skill over its last scored forecasts, and the gate stops a source worse than the market", async () => {
    const s = { ...DEFAULT_SETTINGS.core, skill_min_forecasts: 10, skill_window: 20 }
    for (let i = 0; i < 12; i++) await forecast(`KXA-26DEC07-${i}`, 0.9, 0.6)
    for (let i = 0; i < 12; i++) await resolveForecasts(db.col, `KXA-26DEC07-${i}`, "no")
    const bad = await sourceSkill(db.col, "sports", 20)
    expect(bad).toMatchObject({ source: "sports", n: 12, brier: 0.81, market_brier: 0.36 })
    expect(bad.skill).toBeLessThan(0)
    expect(skillGate(s, bad)).toMatch(/^its last 12 resolved forecasts scored worse than the market/)
    // Too few forecasts, or the gate off: no gate.
    expect(skillGate({ ...s, skill_min_forecasts: 13, skill_window: 20 }, bad)).toBeNull()
    expect(skillGate({ ...s, skill_gate: false }, bad)).toBeNull()
    // Another source is scored on its own.
    expect(await sourceSkill(db.col, "agent", 20)).toMatchObject({ n: 0, skill: null })
    for (let i = 0; i < 12; i++) await forecast(`KXB-26DEC07-${i}`, 0.9, 0.6, "agent")
    for (let i = 0; i < 12; i++) await resolveForecasts(db.col, `KXB-26DEC07-${i}`, "yes")
    const good = await sourceSkill(db.col, "agent", 20)
    expect(good.skill).toBeGreaterThan(0)
    expect(skillGate(s, good)).toBeNull()
  })
})
