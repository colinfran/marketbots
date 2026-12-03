import { DEFAULT_SETTINGS, type Settings } from "@mb/prediction-core/settings"
import { describe, expect, it } from "vitest"
import { computeRiskState, dayStartEquity, dayStartKey, exposureOf, positionOutcome, readDayStart } from "../../src/bot/risk"
import { useTestDb } from "../helpers/db"
import { account, position } from "../helpers/factories"

const db = useTestDb()
const settings = (): Settings => structuredClone(DEFAULT_SETTINGS)

describe("computeRiskState", () => {
  it("sizes from cash less the reserve, never Alpaca's doubled buying power", () => {
    const r = computeRiskState({ account: account({ cash: "6000", equity: "10000", buying_power: "12000" }), openPositions: 3, ordersToday: 4, settings: settings() })
    expect(r).toMatchObject({ equity: 10_000, cash: 6_000, reserve_usd: 500, deployable_cash: 5_500, orders_left: 196, open_positions: 3, daily_loss_hit: false, new_entries_allowed: true, notes: [] })
  })

  it("counts payouts Alpaca hasn't paid yet in equity, and measures the day from its start", () => {
    const r = computeRiskState({ account: account({ cash: "5000", equity: "5000", last_equity: "9000" }), openPositions: 0, ordersToday: 0, pendingPayoutUsd: 2_000, dayStartEquity: 8_000, settings: settings() })
    expect(r).toMatchObject({ equity: 7_000, pending_payout_usd: 2_000, start_of_day_equity: 8_000, day_pnl: -1_000, day_pnl_pct: -12.5, total_return_pct: -30, daily_loss_hit: false })
    // Without a recorded start: Alpaca's last_equity.
    expect(computeRiskState({ account: account({ equity: "7000", last_equity: "9000" }), openPositions: 0, ordersToday: 0, settings: settings() }).daily_loss_hit).toBe(true)
  })

  it("blocks entries at the daily loss, the order limit, the position limit or without cash", () => {
    const s = settings()
    expect(computeRiskState({ account: account({ equity: "7900", last_equity: "10000" }), openPositions: 0, ordersToday: 0, settings: s })).toMatchObject({ daily_loss_hit: true, new_entries_allowed: false })
    expect(computeRiskState({ account: account(), openPositions: 0, ordersToday: 200, settings: s })).toMatchObject({ orders_left: 0, new_entries_allowed: false })
    expect(computeRiskState({ account: account(), openPositions: 60, ordersToday: 0, settings: s }).notes).toEqual(["Max open positions (60) reached: sell one before buying another."])
    expect(computeRiskState({ account: account({ cash: "400" }), openPositions: 0, ordersToday: 0, settings: s })).toMatchObject({ deployable_cash: 0, new_entries_allowed: false })
  })
})

describe("exposureOf", () => {
  it("adds what's at stake by market, event and category", () => {
    const markets: Record<string, { event_ticker: string; category: "sports" | "weather" }> = {
      "KXA-1-X": { event_ticker: "KXA-1", category: "sports" },
      "KXA-1-Y": { event_ticker: "KXA-1", category: "sports" },
      "KXH-2-Z": { event_ticker: "KXH-2", category: "weather" },
    }
    const e = exposureOf(
      [
        { symbol: "KXA-1-X", cost: 100 },
        { symbol: "KXA-1-Y", cost: 50 },
        { symbol: "KXH-2-Z", cost: 30 },
        { symbol: "KXUNKNOWN-1-Q", cost: 10 },
        { symbol: "KXA-1-X", cost: 0 },
      ],
      (s) => markets[s],
    )
    expect(Object.fromEntries(e.byEvent)).toEqual({ "KXA-1": 150, "KXH-2": 30, "KXUNKNOWN-1-Q": 10 })
    expect(Object.fromEntries(e.byCategory)).toEqual({ sports: 150, weather: 30, other: 10 })
    expect(e.total).toBe(190)
  })
})

describe("positionOutcome", () => {
  it("is Alpaca's event_outcome, else the side the books hold", () => {
    expect(positionOutcome(position("X", "no", 1, 0.5), () => "yes")).toBe("no")
    expect(positionOutcome({ ...position("X", "yes", 1, 0.5), event_outcome: null }, () => "no")).toBe("no")
    expect(positionOutcome({ ...position("X", "yes", 1, 0.5), event_outcome: undefined })).toBeNull()
  })
})

describe("dayStartEquity", () => {
  it("records each day's start once and keeps it; a read-only caller records nothing", async () => {
    expect(await dayStartEquity(db.col, "2026-12-03", 10_000, new Date(), { record: false })).toBe(10_000)
    expect(await readDayStart(db.col, "2026-12-03")).toBeNull()
    expect(await dayStartEquity(db.col, "2026-12-03", 10_000)).toBe(10_000)
    expect(await dayStartEquity(db.col, "2026-12-03", 9_000)).toBe(10_000)
    expect(await dayStartEquity(db.col, "2026-12-04", 9_000)).toBe(9_000)
    expect(await readDayStart(db.col, "2026-12-03")).toBe(10_000)
    expect((await db.col.cache.findOne({ _id: dayStartKey("2026-12-04") }))!.data).toEqual({ day: "2026-12-04", equity: 9_000 })
  })
})
