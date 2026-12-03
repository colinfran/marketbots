import { describe, expect, it } from "vitest"
import { convictionScale, MAX_NEW_ENTRIES, normalizePredictionDecisions, type PredictionDecision, predictionDecisionSchema } from "../src/agent"
import { commandSchema } from "../src/commands"
import { realizedTrades } from "../src/fills"
import { bookFromKalshi, isCombo, sizeAtOrBetter } from "../src/kalshi"
import { buyPrice, categoryOf, entityKey, limitCents, markOf, parseTicker, sellPrice, spreadOf, yesMid } from "../src/markets"
import { applySettingsPatch, DEFAULT_SETTINGS, settingsSchema } from "../src/settings"
import { streamTokens } from "@mb/core/stream-token"
import { signEngineRequest, signStreamToken, verifyEngineRequest, verifyStreamToken } from "../src/stream-token"

describe("settings", () => {
  it("validates the defaults", () => {
    expect(settingsSchema.safeParse(DEFAULT_SETTINGS).success).toBe(true)
  })

  it("refuses inconsistent limits", () => {
    const r = applySettingsPatch(DEFAULT_SETTINGS, { risk: { max_position_pct: 30 } })
    expect(r.ok).toBe(false)
    expect(applySettingsPatch(DEFAULT_SETTINGS, { risk: { min_price: 0.5, max_price: 0.5 } }).ok).toBe(false)
    expect(applySettingsPatch(DEFAULT_SETTINGS, { edge: { core_min: 0.2 } }).ok).toBe(false)
  })

  it("accepts a sane change", () => {
    const r = applySettingsPatch(DEFAULT_SETTINGS, { risk: { kelly_fraction: 0.25 } })
    expect(r.ok && r.settings.risk.kelly_fraction).toBe(0.25)
  })
})

describe("commands", () => {
  it("accepts Kalshi tickers longer than the shared 20 characters", () => {
    expect(commandSchema.safeParse({ type: "agent.review", symbols: ["KXNFLGAME-26DEC03KCLAR-LAR"] }).success).toBe(true)
    expect(commandSchema.safeParse({ type: "position.close", symbol: "KXFED-26DEC-T4.00", outcome: "no" }).success).toBe(true)
    expect(commandSchema.safeParse({ type: "position.close", symbol: "kxfed", outcome: "no" }).success).toBe(false)
  })
})

describe("stream tokens", () => {
  const secret = "x".repeat(64)

  it("signs with the prediction prefix, and refuses another bot's tokens", () => {
    const { token } = signStreamToken("owner", secret, { now: 1_000_000 })
    const check = verifyStreamToken(token, secret, 1_000_000 + 30_000)
    expect(check.ok && check.payload.scope).toBe("owner")
    const stock = streamTokens("smb-stream.").sign("owner", secret, { now: 1_000_000 }).token
    expect(verifyStreamToken(stock, secret, 1_000_000).ok).toBe(false)
  })

  it("signs the dashboard's requests", () => {
    const request = { method: "POST", path: "/v1/commands", body: "{}" }
    const headers = signEngineRequest(secret, request, 5_000)
    expect(verifyEngineRequest(secret, request, { timestamp: headers["x-mb-timestamp"], signature: headers["x-mb-signature"] }, 5_000)).toBe(true)
  })
})

describe("markets", () => {
  const q = { yes_bid: 0.46, yes_ask: 0.47, last: 0.47 }

  it("prices both sides at the touch", () => {
    expect(buyPrice(q, "yes")).toBe(0.47)
    expect(buyPrice(q, "no")).toBe(0.54)
    expect(sellPrice(q, "yes")).toBe(0.46)
    expect(sellPrice(q, "no")).toBe(0.53)
    expect(yesMid(q)).toBe(0.465)
    expect(spreadOf(q)).toBe(0.01)
    expect(markOf(q, "no")).toBe(0.53)
    expect(buyPrice({ yes_bid: 0, yes_ask: 1 }, "yes")).toBeNull()
  })

  it("rounds limits to cents toward the edge", () => {
    expect(limitCents(0.4699, "down")).toBe(0.46)
    expect(limitCents(0.4601, "up")).toBe(0.47)
    expect(limitCents(0.001, "down")).toBe(0.01)
    expect(limitCents(1.2, "up")).toBe(0.99)
  })

  it("maps categories, tickers and entities", () => {
    expect(categoryOf("Climate and Weather")).toBe("weather")
    expect(categoryOf("Sports")).toBe("sports")
    expect(categoryOf("Exotics")).toBe("other")
    expect(parseTicker("KXNFLGAME-26DEC03KCLAR-LAR")).toEqual({ series: "KXNFLGAME", event: "KXNFLGAME-26DEC03KCLAR", market: "KXNFLGAME-26DEC03KCLAR-LAR" })
    expect(parseTicker("KXFED-26DEC-T4.00").event).toBe("KXFED-26DEC")
    expect(entityKey("person", "Donald Trump")).toBe("person:donald-trump")
    expect(entityKey("team", "nfl", "KC")).toBe("team:nfl:kc")
  })
})

describe("Kalshi's order book", () => {
  // From the 2026-12-02 probe: Yes bids up to 0.46, No bids up to 0.53 (a Yes ask of 0.47).
  const ob = {
    orderbook_fp: {
      yes_dollars: [["0.4400", "20273.85"], ["0.4500", "161303.55"], ["0.4600", "294854.22"]] as [string, string][],
      no_dollars: [["0.5100", "685443.27"], ["0.5200", "1590079.72"], ["0.5300", "927715.23"]] as [string, string][],
    },
  }

  it("turns No bids into Yes asks, best first", () => {
    const book = bookFromKalshi(ob)
    expect(book.yes_bids[0]).toEqual({ price: 0.46, size: 294854.22 })
    expect(book.yes_asks[0]).toEqual({ price: 0.47, size: 927715.23 })
    expect(sizeAtOrBetter(book, "yes", 0.47)).toBeCloseTo(927715.23, 2)
    expect(sizeAtOrBetter(book, "no", 0.54)).toBeCloseTo(294854.22, 2)
    expect(sizeAtOrBetter(book, "yes", 0.46)).toBe(0)
  })

  it("spots combos", () => {
    expect(isCombo({ event_ticker: "KXMVECROSSCATEGORY-S2026", mve_collection_ticker: "KXMVECROSSCATEGORY-R" })).toBe(true)
    expect(isCombo({ event_ticker: "KXNFLGAME-26DEC03KCLAR" })).toBe(false)
  })
})

describe("the agent's decisions", () => {
  const d = (over: Partial<PredictionDecision>): PredictionDecision => ({
    symbol: "KXNFLGAME-26DEC03KCLAR-LAR",
    outcome: "yes",
    action: "buy",
    p_yes: 0.6,
    p_no: 0.4,
    max_price: 0.5,
    conviction: 7,
    horizon: "settlement",
    take_profit: null,
    stop: null,
    thesis: "t",
    evidence: ["e"],
    ...over,
  })
  const ctx = { known: () => true, held: () => null }

  it("bounds probabilities, convictions and prices", () => {
    const { decisions } = normalizePredictionDecisions([d({ p_yes: 1.4, p_no: -0.4, conviction: 40, stop: 0.6, take_profit: 0.45 })], ctx)
    expect(decisions[0]).toMatchObject({ p_yes: 0.99, p_no: 0.01, probability: 0.99, conviction: 10, stop: null, take_profit: null })
  })

  it("takes both probabilities, each named by its side, and drops a buy whose two don't add to 1", () => {
    // The answer's fields: the reasoning, then both probabilities, then the side (the model writes them in order).
    expect(Object.keys(predictionDecisionSchema.shape).slice(0, 6)).toEqual(["symbol", "thesis", "evidence", "p_yes", "p_no", "outcome"])
    const { decisions, dropped } = normalizePredictionDecisions(
      [
        d({ outcome: "no", p_yes: 0.022, p_no: 0.978 }),
        d({ symbol: "KXTEST-26DEC-B", p_yes: 0.7, p_no: 0.3 }),
        // 2026-12-03, prompt v2: "my p_yes for No is 66%".
        d({ symbol: "KXTEST-26DEC-C", outcome: "no", p_yes: 0.66, p_no: 0.66 }),
      ],
      ctx,
    )
    expect(decisions.map((x) => [x.outcome, x.p_yes, x.p_no, x.probability])).toEqual([
      ["no", 0.022, 0.978, 0.978],
      ["yes", 0.7, 0.3, 0.7],
    ])
    expect(dropped).toEqual(["KXTEST-26DEC-C: p_yes 0.66 and p_no 0.66 don't add to 1, so the side is unclear; nothing bought"])
  })

  it("acts on the side held whatever side a sale, exit change or hold names", () => {
    // 2026-12-03, the first answer of prompt v2: a hold of a Yes position at p_yes 0.998, named No.
    const { decisions, dropped } = normalizePredictionDecisions([d({ action: "hold", outcome: "no", p_yes: 0.998, p_no: 0.002 })], { known: () => true, held: () => "yes" })
    expect(dropped).toEqual([])
    expect(decisions[0]).toMatchObject({ action: "hold", outcome: "yes", p_yes: 0.99, probability: 0.99 })
    const [sale] = normalizePredictionDecisions([d({ action: "sell", outcome: "yes", p_yes: 0.8, p_no: 0.2 })], { known: () => true, held: () => "no" }).decisions
    expect(sale).toMatchObject({ outcome: "no", probability: 0.2 })
    // A held position's decision keeps the probability named by its side, even when the two disagree.
    const [hold] = normalizePredictionDecisions([d({ action: "hold", outcome: "no", p_yes: 0.66, p_no: 0.66 })], { known: () => true, held: () => "no" }).decisions
    expect(hold).toMatchObject({ outcome: "no", probability: 0.66 })
  })

  it("drops unknown markets, repeats, flips and extra entries", () => {
    const many = Array.from({ length: MAX_NEW_ENTRIES + 2 }, (_, i) => d({ symbol: `KXTEST-26DEC-M${i}` }))
    const { decisions, dropped } = normalizePredictionDecisions([...many, many[0]!], ctx)
    expect(decisions).toHaveLength(MAX_NEW_ENTRIES)
    expect(dropped).toHaveLength(2)
    const held = normalizePredictionDecisions([d({ outcome: "no" })], { known: () => true, held: () => "yes" })
    expect(held.decisions).toHaveLength(0)
    const sell = normalizePredictionDecisions([d({ action: "sell" })], { known: () => true, held: () => "yes" })
    expect(sell.decisions).toHaveLength(1)
    expect(normalizePredictionDecisions([d({ action: "sell" })], ctx).dropped[0]).toContain("nothing is held")
    expect(normalizePredictionDecisions([d({})], { known: () => false, held: () => null }).dropped[0]).toContain("not a market")
  })

  it("scales Kelly by conviction", () => {
    expect(convictionScale(1)).toBeCloseTo(0.75, 9)
    expect(convictionScale(10)).toBeCloseTo(1.25, 9)
  })
})

describe("realized P&L", () => {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 2, 0, m))

  it("closes sales first in first out, fees included", () => {
    const { closed, open } = realizedTrades([
      { symbol: "M", outcome: "yes", side: "buy", qty: 10, price: 0.4, at: at(0), order_id: "a" },
      { symbol: "M", outcome: "yes", side: "buy", qty: 10, price: 0.5, at: at(1), order_id: "b" },
      { symbol: "M", outcome: "yes", side: "sell", qty: 15, price: 0.6, at: at(2), order_id: "c" },
    ])
    expect(closed).toHaveLength(2)
    expect(closed[0]!.pnl_usd).toBeCloseTo(10 * (0.6 - 0.02 - 0.42), 2)
    expect(closed[1]!.pnl_usd).toBeCloseTo(5 * (0.6 - 0.02 - 0.52), 2)
    expect(open.get("M:yes")).toEqual({ qty: 5, cost: 2.6 })
  })

  it("settles what is left at $1 or $0, without an exit fee", () => {
    const won = realizedTrades([{ symbol: "M", outcome: "no", side: "buy", qty: 100, price: 0.54, at: at(0), order_id: "a" }], [{ symbol: "M", outcome: "no", won: true, at: at(5) }])
    expect(won.closed[0]).toMatchObject({ how: "settlement", exit_price: 1, pnl_usd: 44 })
    const lost = realizedTrades([{ symbol: "M", outcome: "no", side: "buy", qty: 100, price: 0.54, at: at(0), order_id: "a" }], [{ symbol: "M", outcome: "no", won: false, at: at(5) }])
    expect(lost.closed[0]!.pnl_usd).toBe(-56)
    expect(lost.open.size).toBe(0)
  })
})
