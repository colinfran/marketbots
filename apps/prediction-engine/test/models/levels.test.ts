import { silentLogger } from "@mb/engine-kit/log"
import { describe, expect, it } from "vitest"
import { KrakenFeed, parseOhlc, parseTicker } from "../../src/feeds/kraken"
import { parseChart, YahooFeed } from "../../src/feeds/yahoo"
import { futuresOpen, indexSessionOpen, LevelsModel, parseLevelMarket, parseStrike, strikeDistance, vol5m, volOf } from "../../src/models/levels"
import { fakeFetch, fixture, market, settingsWith } from "./helpers"

const NOW = new Date("2026-12-03T07:50:00Z")

const kraken = (at = NOW) => {
  const feed = new KrakenFeed(fakeFetch([]).request, silentLogger)
  const spot = parseTicker(fixture("kraken-ticker.json"), ["XBTUSD"]).XBTUSD!
  const closes = parseOhlc(fixture("kraken-ohlc-xbtusd.json"), "XBTUSD").map((r) => r.close)
  feed.set("BTC", { price: spot, at }, closes.slice(-288), closes)
  return feed
}

const yahoo = (charts: Record<string, ReturnType<typeof parseChart>>) => {
  const feed = new YahooFeed(fakeFetch([]).request, silentLogger, () => true)
  for (const [s, c] of Object.entries(charts)) feed.set(s, c)
  return feed
}

describe("level markets", () => {
  it("parses every strike format Kalshi uses", () => {
    expect(parseStrike("$69,250 or above", "")).toMatchObject({ kind: "above", lo: 69250, hi: null })
    expect(parseStrike("$49,749.99 or below", "")).toMatchObject({ kind: "below", lo: null, hi: 49749.99 })
    expect(parseStrike("$69,000 to 69,249.99", "")).toMatchObject({ kind: "range", lo: 69000, hi: 69249.99 })
    expect(parseStrike("7,545 or above", "")).toMatchObject({ kind: "above", lo: 7545 })
    expect(parseStrike("Above $3.500", "")).toMatchObject({ kind: "above", lo: 3.5 })
    expect(parseStrike("Target Price: $56,909.22", "")).toMatchObject({ kind: "above", lo: 56909.22 })
    expect(parseStrike(null, "Will the S&P 500 be between 7725 and 7749.9999 on Dec 3, 2026 at 4pm EST?")).toMatchObject({ kind: "range", lo: 7725, hi: 7749.9999 })
    expect(parseStrike(null, "Will the S&P 500 be below 7050 on Dec 3?")).toMatchObject({ kind: "below", hi: 7050 })
    expect(parseStrike("Tie", "Who wins?")).toBeNull()
  })

  it("covers crypto, the indices and natural gas; leaves out gold, WTI and the barrier markets", () => {
    expect(parseLevelMarket(market("KXBTCD-26DEC0317-T56499.99"))).toMatchObject({ asset: { code: "BTC" }, kind: "above", lo: 56500, fifteen: false })
    expect(parseLevelMarket(market("KXBTCD-26DEC0317-T56499.99"))!.settle.toISOString()).toBe("2026-12-03T22:00:00.000Z")
    expect(parseLevelMarket(market("KXBTC-26DEC0317-B56625"))).toMatchObject({ kind: "range", lo: 56500, hi: 56749.99 })
    expect(parseLevelMarket(market("KXBTC15M-26DEC030215-15"))).toMatchObject({ kind: "above", lo: 56909.22, fifteen: true })
    expect(parseLevelMarket(market("KXSOLE-26DEC0317-B66"))).toMatchObject({ asset: { code: "SOL" }, kind: "range", lo: 66, hi: 66.9999 })
    expect(parseLevelMarket(market("KXDOGED-26DEC0317-T0.0549999"))).toMatchObject({ asset: { code: "DOGE" }, lo: 0.055 })
    expect(parseLevelMarket(market("KXINXU-26DEC03H1000-T7394.9999"))).toMatchObject({ asset: { symbol: "^GSPC" }, lo: 7395 })
    expect(parseLevelMarket(market("KXNASDAQ100U-26DEC03H1200-T27529.99"))).toMatchObject({ asset: { symbol: "^NDX" } })
    expect(parseLevelMarket(market("KXNATGASD-26DEC0317-T3.500"))).toMatchObject({ asset: { symbol: "NG=F" }, lo: 3.5 })
    expect(parseLevelMarket(market("KXWTI-26DEC0314-T86.49"))).toBeNull()
    expect(parseLevelMarket(market("KXGOLDD-26DEC0317-T3674"))).toBeNull()
    // The rules must name the settlement source this model approximates.
    expect(parseLevelMarket(market("KXBTCD-26DEC0317-T56499.99", { rules: "If Bitcoin closes above 56499.99 on Coinbase…" }))).toBeNull()
  })

  it("estimates volatility from 5-minute returns only, skipping overnight gaps", () => {
    const bars = Array.from({ length: 60 }, (_, i) => ({ t: i * 300_000 + (i >= 30 ? 17 * 3_600_000 : 0), close: 100 * Math.exp(0.001 * Math.sin(i)) * (i >= 30 ? 1.05 : 1) }))
    const v = vol5m(bars, 365 * 86_400)!
    expect(v.n).toBe(58) // the 5% overnight jump is not a 5-minute move
    expect(v.vol).toBeLessThan(0.5)
    expect(vol5m(bars.slice(0, 10), 365 * 86_400)).toBeNull()
    const closes = parseOhlc(fixture("kraken-ohlc-xbtusd.json"), "XBTUSD").map((r) => r.close)
    const hourlyLike = volOf(closes, 3600, 365 * 86_400)!.vol
    const fiveMin = volOf(closes, 300, 365 * 86_400)!.vol
    expect(hourlyLike * Math.sqrt(12)).toBeCloseTo(fiveMin, 6) // the same returns read as hourly bars
    expect(strikeDistance(100, { kind: "above", lo: 110, hi: null }, 0.5, 1 / 365)).toBeCloseTo(Math.log(1.1) / (0.5 * Math.sqrt(1 / 365)), 6)
    expect(strikeDistance(100, { kind: "range", lo: 95, hi: 105 }, 0.5, 1 / 365)).toBe(0)
  })

  it("knows the equity session and the energy futures' hours (New York time)", () => {
    expect(indexSessionOpen(new Date("2026-12-03T14:45:00Z"))).toBe(true) // Thu 9:45
    expect(indexSessionOpen(new Date("2026-12-03T14:15:00Z"))).toBe(false) // 9:15
    expect(indexSessionOpen(new Date("2026-12-05T15:00:00Z"))).toBe(false) // Saturday
    expect(futuresOpen(new Date("2026-12-03T22:30:00Z"))).toBe(false) // 17:30 break
    expect(futuresOpen(new Date("2026-12-03T23:30:00Z"))).toBe(true)
    expect(futuresOpen(new Date("2026-12-06T22:00:00Z"))).toBe(false) // Sunday 17:00
    expect(futuresOpen(new Date("2026-12-06T23:30:00Z"))).toBe(true) // Sunday 18:30
  })
})

describe("the volatility model", () => {
  it("prices Bitcoin's 5 pm levels: complements, ranges and a sane centre", () => {
    const model = new LevelsModel(kraken(), yahoo({}), () => settingsWith())
    const p = (t: string) => model.price(parseLevelMarket(market(t))!, NOW)!
    const atm = p("KXBTCD-26DEC0317-T56249.99")
    expect(atm.model).toBe("levels")
    expect(atm.p_yes).toBeGreaterThan(0.4)
    expect(atm.p_yes).toBeLessThan(0.55)
    expect(atm.confidence).toBe(0.75)
    expect(atm.inputs).toMatchObject({ asset: "Bitcoin", source: "Kraken", strike: "≥ 56,250" })
    expect(Number(atm.inputs.vol_pct)).toBeGreaterThanOrEqual(25)
    const higher = p("KXBTCD-26DEC0317-T56999.99")
    expect(higher.p_yes).toBeLessThan(atm.p_yes)
    // P(56,500 ≤ S ≤ 56,749.99) = P(S ≥ 56,500) − P(S ≥ 56,750), near enough.
    const range = p("KXBTC-26DEC0317-B56625").p_yes
    expect(range).toBeCloseTo(p("KXBTCD-26DEC0317-T56499.99").p_yes - p("KXBTCD-26DEC0317-T56749.99").p_yes, 3)
    // Far strikes are trusted less: a lognormal's tails are thin.
    const spec = parseLevelMarket(market("KXBTCD-26DEC0317-T56999.99"))!
    const far = model.price({ ...spec, lo: 60_000 }, NOW)!
    expect(far.confidence).toBeLessThan(0.6)
  })

  it("floors the volatility, trusts 15-minute markets less, and refuses stale spots and the last minute", () => {
    const calm = new LevelsModel(kraken(), yahoo({}), () => settingsWith((s) => (s.models.levels.crypto_vol_floor_pct = 300)))
    expect(calm.price(parseLevelMarket(market("KXBTCD-26DEC0317-T56249.99"))!, NOW)!.inputs.vol_pct).toBe(300)
    const model = new LevelsModel(kraken(), yahoo({}), () => settingsWith())
    const fifteen = parseLevelMarket(market("KXBTC15M-26DEC030215-15"))!
    const at = new Date("2026-12-03T07:05:00Z")
    const fv = new LevelsModel(kraken(at), yahoo({}), () => settingsWith()).price(fifteen, at)!
    expect(fv.confidence).toBeLessThanOrEqual(0.5)
    expect(model.price(fifteen, NOW)).toBeNull() // settled at 07:15
    const daily = parseLevelMarket(market("KXBTCD-26DEC0317-T56249.99"))!
    expect(model.price(daily, new Date(NOW.getTime() + 11 * 60_000))).toBeNull() // spot 11 minutes old
    expect(model.price(daily, new Date("2026-12-03T21:59:30Z"))).toBeNull()
    expect(new LevelsModel(kraken(), yahoo({}), () => settingsWith((s) => (s.models.levels.enabled = false))).price(daily, NOW)).toBeNull()
  })

  it("prices the S&P 500 only in the session it settles in, and natural gas from the front month", () => {
    const gspc = parseChart(fixture("yahoo-chart-gspc.json"), NOW)
    const inSession = new Date("2026-12-03T14:45:00Z")
    const spec = parseLevelMarket(market("KXINXU-26DEC03H1000-T7394.9999"))!
    expect(new LevelsModel(kraken(), yahoo({ "^GSPC": gspc }), () => settingsWith()).price(spec, NOW)).toBeNull() // before the open
    const live = new LevelsModel(kraken(), yahoo({ "^GSPC": { ...gspc, price: 7400, priceAt: inSession } }), () => settingsWith())
    const fv = live.price(spec, inSession)!
    expect(fv.p_yes).toBeGreaterThan(0.5) // 7,400 now, ≥ 7,395 in 15 minutes
    expect(fv.inputs.source).toBe("Yahoo ^GSPC")
    expect(live.explain(spec, NOW)).toContain("priced only during the regular session")

    const ng = parseChart(fixture("yahoo-chart-ngf.json"), NOW)
    const gas = new LevelsModel(kraken(), yahoo({ "NG=F": ng }), () => settingsWith())
    const t = new Date(ng.priceAt.getTime() + 60_000)
    const above = gas.price(parseLevelMarket(market("KXNATGASD-26DEC0317-T3.500"))!, t)!
    expect(above.p_yes).toBeGreaterThan(0.3) // 3.488 now, above 3.500 at 5 pm
    expect(above.p_yes).toBeLessThan(0.5)
    expect(gas.wants([parseLevelMarket(market("KXNATGASD-26DEC0317-T3.500"))!, spec, parseLevelMarket(market("KXETHD-26DEC0317-T1569.99"))!])).toEqual({ kraken: ["ETH"], yahoo: ["NG=F", "^GSPC"] })
  })
})
