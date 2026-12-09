import { DEFAULT_SETTINGS } from "@mb/prediction-core/settings"
import { beforeEach, describe, expect, it } from "vitest"
import { CutLosses, cutLossVerdict } from "../../src/bot/cut-loss"
import { fakeBroker, type FakeBroker } from "../helpers/broker"
import { makeWorld, type World } from "../helpers/ctx"
import { useTestDb } from "../helpers/db"
import { TICKER } from "../helpers/factories"

const db = useTestDb()
let w: World
let broker: FakeBroker
let rule: CutLosses
let clock: number

const MIN = 60_000
const s = DEFAULT_SETTINGS.exit

beforeEach(async () => {
  broker = fakeBroker()
  w = await makeWorld(db.col, { broker })
  await w.market(TICKER, { bid: 0.45, ask: 0.47 })
  clock = Date.now()
  w.ctx.now = () => new Date(clock)
  rule = new CutLosses({ ctx: w.ctx, exec: w.exec })
})

/** A core position on Yes at 47¢: 2,040 contracts. */
const coreBuy = () => w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "Books 60%." })

describe("cutLossVerdict", () => {
  it("is due when the side held is bid at 15¢ or less, at half its cost or less, and recovers 3¢ after the fee", () => {
    // Dec 7: No on Bitcoin above $47,250 bought at 71¢, bid 15¢ by 3 pm.
    expect(cutLossVerdict("no", 0.71, 0.15, s)).toEqual({
      due: true,
      bid: 0.15,
      reason: "cut loss: the market gives No 15% (bid 15¢, 71¢ paid); selling recovers 13¢ a contract after the fee rather than holding it to $0",
    })
  })

  it("holds a position the market still gives a real chance, or that hasn't lost half its cost", () => {
    expect(cutLossVerdict("no", 0.74, 0.23, s)).toEqual({ due: false, why: "No bid 23¢ is above 15¢" })
    expect(cutLossVerdict("yes", 0.2, 0.12, s)).toEqual({ due: false, why: "Yes bid 12¢ is above 50% of the 20¢ paid" })
  })

  it("holds a long shot to the end: the fee would take what's left", () => {
    // Dec 7: Yes on the S&P 500 above 7315 bought at 9¢, bid 4¢ within the hour.
    expect(cutLossVerdict("yes", 0.09, 0.04, s)).toEqual({ due: false, why: "4¢ less the 2¢ fee recovers 2¢, under 3¢: nothing worth selling for" })
  })

  it("does nothing without a bid or a cost", () => {
    expect(cutLossVerdict("yes", 0.5, null, s)).toEqual({ due: false, why: "no Yes bid" })
    expect(cutLossVerdict("yes", null, 0.05, s)).toEqual({ due: false, why: "cost unknown" })
  })
})

describe("CutLosses", () => {
  it("sells a lost position once the verdict has held for confirm_minutes, at Alpaca's bid, and never buys the market again", async () => {
    expect((await coreBuy()).status).toBe("executed")
    w.move(TICKER, 0.1, 0.12)
    // Due, but not confirmed yet.
    expect(await rule.check()).toEqual([])
    clock += 2 * MIN
    expect(await rule.check()).toEqual([])
    expect(broker.holdings.get(TICKER)).toMatchObject({ qty: 2_040 })
    clock += MIN
    expect(await rule.check()).toEqual([expect.stringMatching(/^KXNFLGAME-26DEC07DALSEA-SEA yes: executed: sold 2040 Yes at 10¢ \(cut loss: the market gives Yes 10%/)])
    expect(broker.holdings.size).toBe(0)
    expect(await db.col.plans.countDocuments()).toBe(0)
    const sale = await db.col.decisions.findOne({ action: "sell" })
    expect(sale).toMatchObject({ status: "executed", decider: "rules", trigger_kind: "price_move", price: 0.1 })
    expect(sale!.checks.map((c) => c.name)).toEqual(["seller", "broker", "Alpaca's hours", "held", "buyer", "cut loss"])
    expect(w.alerts.at(-1)).toMatchObject({ level: "success", title: expect.stringContaining("Sold 2040 Yes") })

    // Back where it was bought, after the cooldown: still not bought again.
    w.settings.current.risk.reentry_cooldown_minutes = 0
    w.move(TICKER, 0.45, 0.47)
    const again = await coreBuy()
    expect(again).toMatchObject({ status: "rejected", reason: "the cut-loss rule sold this market as all but lost: it isn't bought again" })
    expect(again.checks.find((c) => !c.ok)?.name).toBe("not cut here")
  })

  it("starts the confirmation over when the bid recovers in between", async () => {
    await coreBuy()
    w.move(TICKER, 0.1, 0.12)
    await rule.check()
    clock += 2 * MIN
    w.move(TICKER, 0.3, 0.32)
    expect(await rule.check()).toEqual([])
    w.move(TICKER, 0.1, 0.12)
    clock += 2 * MIN
    expect(await rule.check()).toEqual([])
    expect(broker.holdings.get(TICKER)).toMatchObject({ qty: 2_040 })
  })

  it("doesn't sell when Alpaca's bid doesn't confirm it, and waits before trying again", async () => {
    await coreBuy()
    w.move(TICKER, 0.1, 0.12)
    broker.setQuote(TICKER, 0.3, 0.32)
    await rule.check()
    clock += 3 * MIN
    expect(await rule.check()).toEqual([`${TICKER} yes: rejected: on Alpaca's bid: Yes bid 30¢ is above 15¢`])
    clock += MIN
    expect(await rule.check()).toEqual([])
    expect(broker.holdings.get(TICKER)).toMatchObject({ qty: 2_040 })
  })

  it("waits for Alpaca's hours, and does nothing when switched off", async () => {
    await coreBuy()
    w.move(TICKER, 0.1, 0.12)
    broker.clockOpen = false
    await rule.check()
    clock += 3 * MIN
    expect(await rule.check()).toEqual([])
    w.settings.current.exit.cut_losses = false
    broker.clockOpen = true
    clock += 3 * MIN
    expect(await rule.check()).toEqual([])
    expect(broker.holdings.get(TICKER)).toMatchObject({ qty: 2_040 })
  })
})
