import { describe, expect, it } from "vitest"
import { brierScore, compact, contracts, edge, outcomeLabel, pct, points, price, prob, timeLeft, titleCase, tone, usd } from "@/lib/format"

const MINUS = "−"

describe("usd", () => {
  it("formats dollars with cents and thousands separators, a true minus and an optional plus", () => {
    expect(usd(1234.5)).toBe("$1,234.50")
    expect(usd(-5)).toBe(`${MINUS}$5.00`)
    expect(usd(12, { sign: true })).toBe("+$12.00")
    expect(usd(10_000, { whole: true })).toBe("$10,000")
  })

  it.each([null, undefined, NaN, Infinity])("renders %s as a dash", (value) => {
    expect(usd(value)).toBe("—")
  })
})

describe("price", () => {
  it("shows a contract's price in cents under a dollar", () => {
    expect(price(0.46)).toBe("46¢")
    expect(price(0.04)).toBe("4¢")
    expect(price(0.99)).toBe("99¢")
    expect(price(0)).toBe("0¢")
  })

  it("keeps Kalshi's tenths of a cent", () => {
    expect(price(0.465)).toBe("46.5¢")
    expect(price(0.4600001)).toBe("46¢")
  })

  it("shows a dollar or more in dollars (a winner's payout)", () => {
    expect(price(1)).toBe("$1.00")
    expect(price(1.5)).toBe("$1.50")
  })

  it.each([null, undefined, NaN])("renders %s as a dash", (value) => {
    expect(price(value)).toBe("—")
  })
})

describe("edge", () => {
  it("signs a difference in cents", () => {
    expect(edge(0.06)).toBe("+6¢")
    expect(edge(-0.025)).toBe(`${MINUS}2.5¢`)
    expect(edge(0)).toBe("0¢")
    expect(edge(0.0001)).toBe("0¢")
    expect(edge(null)).toBe("—")
  })
})

describe("prob", () => {
  it("shows a probability as a whole percentage", () => {
    expect(prob(0.58)).toBe("58%")
    expect(prob(0.583)).toBe("58%")
    expect(prob(0)).toBe("0%")
    expect(prob(1)).toBe("100%")
  })

  it("keeps one decimal near the ends", () => {
    expect(prob(0.004)).toBe("0.4%")
    expect(prob(0.996)).toBe("99.6%")
  })

  it("renders missing values as a dash", () => {
    expect(prob(null)).toBe("—")
    expect(prob(undefined)).toBe("—")
  })
})

describe("points", () => {
  it("shows a price move in probability points", () => {
    expect(points(0.03)).toBe("+3 pts")
    expect(points(-0.005)).toBe(`${MINUS}0.5 pts`)
    expect(points(0)).toBe("0 pts")
    expect(points(null)).toBe("—")
  })
})

describe("contracts and compact", () => {
  it("shows whole contracts with separators", () => {
    expect(contracts(1200)).toBe("1,200")
    expect(contracts(7)).toBe("7")
    expect(contracts(null)).toBe("—")
  })

  it("abbreviates volumes", () => {
    expect(compact(950)).toBe("950")
    expect(compact(25_200)).toBe("25.2K")
    expect(compact(1_400_000)).toBe("1.4M")
  })
})

describe("brierScore, outcomeLabel", () => {
  it("formats a Brier score to three decimals", () => {
    expect(brierScore(0.1823)).toBe("0.182")
    expect(brierScore(null)).toBe("—")
  })

  it("names the sides", () => {
    expect(outcomeLabel("yes")).toBe("Yes")
    expect(outcomeLabel("no")).toBe("No")
    expect(outcomeLabel(null)).toBe("—")
  })
})

describe("timeLeft", () => {
  const now = Date.parse("2026-12-03T12:00:00Z")
  it("counts down to a close", () => {
    expect(timeLeft(new Date(now + 12 * 60_000), now)).toBe("in 12m")
    expect(timeLeft(new Date(now + 130 * 60_000), now)).toBe("in 2h 10m")
    expect(timeLeft(new Date(now + 3 * 3_600_000), now)).toBe("in 3h")
    expect(timeLeft(new Date(now + (3 * 24 + 4) * 3_600_000), now)).toBe("in 3d 4h")
    expect(timeLeft(new Date(now - 1000), now)).toBe("closed")
    expect(timeLeft(null, now)).toBe("—")
  })
})

describe("shared helpers", () => {
  it("re-exports pct, tone and titleCase", () => {
    expect(pct(1.234)).toBe("+1.23%")
    expect(tone(-0.01)).toBe("text-loss")
    expect(titleCase("adjust_exits")).toBe("Adjust Exits")
  })
})
