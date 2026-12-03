import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { silentLogger } from "@mb/engine-kit/log"
import { DEFAULT_SETTINGS } from "@mb/prediction-core/settings"
import type { WireFetch } from "@mb/wire/fetch"
import { parseFeed } from "@mb/wire/kinds/rss"
import { MetricWatcher, type MetricRule } from "@mb/wire/metrics"
import { afterAll, beforeAll, describe, it, vi } from "vitest"
import { buildCatalog } from "../../src/wire/catalog"
import { EntityIndex } from "../../src/wire/entities"
import { aaaItems, parseAaa } from "../../src/wire/sources/economy"
import { netflixItems, parseNetflixTop10, parseRtPage, rtItems } from "../../src/wire/sources/entertainment"
import { kalshiMarkets, KALSHI_SERIES, polymarketMarkets } from "../../src/wire/sources/odds"
import { scotusItems } from "../../src/wire/sources/politics"
import { moneylineProbabilities, scoreboardItems } from "../../src/wire/sources/sports"
import { nwsAlertItems } from "../../src/wire/sources/weather"
import type { SourceContext, SourceSpec } from "../../src/wire/types"
import { MARKETS } from "../wire/markets"
import { checkNoOrphans, matchJson } from "./snapshot"

/**
 * Parsed items for every saved source payload in test/fixtures/wire. Where a fixture belongs to a
 * catalog entry with its own parser (json `map`, rss `refine`, html `mapHtml`), that parser runs;
 * otherwise the exported function the source's poll calls. Sources that watch a metric get a
 * recording MetricWatcher: on a fresh watcher the first reading is only a baseline (no items), so
 * the snapshot also lists every reading the parser extracted (key, value, time, rules).
 *
 * The entity index is built from the test markets (test/wire/markets.ts) and every one of its
 * entities is tracked, so every entity a parser can find reaches the output.
 */

const DIR = join(__dirname, "..", "fixtures", "wire")
const text = (name: string) => readFileSync(join(DIR, name), "utf8")
const json = (name: string) => JSON.parse(text(name))

/** The time the wire tests use; every parser gets it, and Date is pinned to it as well. */
const NOW = new Date("2026-12-03T08:00:00Z")

const index = new EntityIndex()
index.setMarkets(MARKETS)

const makeCtx = (now = NOW) =>
  ({
    fetch: {} as unknown as WireFetch,
    log: silentLogger,
    env: {},
    symbols: () => ({ universe: index.all(), held: [], focus: [] }),
    now: () => now,
    settings: () => DEFAULT_SETTINGS.wire,
  }) satisfies SourceContext

const CATALOG = buildCatalog({ index, forecasts: () => [] })

const spec = (id: string): SourceSpec => {
  const s = CATALOG.find((x) => x.id === id)
  if (!s) throw new Error(`no catalog entry ${id}`)
  return s
}

/** A MetricWatcher that records every reading it is given. */
const recordingWatcher = () => {
  const watcher = new MetricWatcher()
  const readings: unknown[] = []
  const observe = watcher.observe.bind(watcher)
  watcher.observe = (key: string, value: number, at: number, rs: MetricRule[]) => {
    readings.push({ key, value, at: new Date(at), rules: rs.map((r) => r.id) })
    return observe(key, value, at, rs)
  }
  return { watcher, readings }
}

type Parsed = Record<string, unknown> & { parser: string }

const PARSERS: Record<string, () => Parsed> = {
  "aaa-national.html": () => {
    const prices = parseAaa(text("aaa-national.html"))
    return { parser: "parseAaa + aaaItems (aaa:gas mapHtml)", prices, output: spec("aaa:gas").mapHtml!(text("aaa-national.html"), makeCtx()), direct: aaaItems(prices) }
  },
  "espn-news-nfl.json": () => ({ parser: "espn:nfl.map (every index entity tracked)", output: spec("espn:nfl").map!(json("espn-news-nfl.json"), makeCtx()) }),
  "espn-scoreboard-nba.json": () => {
    const body = json("espn-scoreboard-nba.json")
    const states = new Map<string, string>()
    const { watcher } = recordingWatcher()
    const as = (state: string) => {
      const copy = structuredClone(body)
      for (const e of copy.events) e.status.type.state = state
      return copy
    }
    return {
      parser: "scoreboardItems: the fixture's games as scheduled (baseline), then live, then as saved (final)",
      baseline: scoreboardItems(as("pre"), "nba", states, watcher, makeCtx(), index),
      started: scoreboardItems(as("in"), "nba", states, watcher, makeCtx(), index),
      output: scoreboardItems(body, "nba", states, watcher, makeCtx(), index),
    }
  },
  "espn-scoreboard-nfl.json": () => {
    const body = json("espn-scoreboard-nfl.json")
    const { watcher, readings } = recordingWatcher()
    return {
      parser: "moneylineProbabilities per game, then scoreboardItems on a fresh watcher (moneyline readings only)",
      probabilities: (body.events as { id: string }[]).map((e) => ({ id: e.id, ...moneylineProbabilities(e as Parameters<typeof moneylineProbabilities>[0]) })),
      output: scoreboardItems(body, "nfl", new Map(), watcher, makeCtx(), index),
      readings,
    }
  },
  "kalshi-presnomd.json": () => {
    const series = KALSHI_SERIES.find((s) => s.series === "KXPRESNOMD")!
    return { parser: "kalshiMarkets (KXPRESNOMD)", series, output: kalshiMarkets(json("kalshi-presnomd.json").markets, series) }
  },
  "ll2-upcoming.json": () => ({ parser: "ll2:launches.map", output: spec("ll2:launches").map!(json("ll2-upcoming.json"), makeCtx()) }),
  "netflix-top10-global.tsv": () => {
    const rows = parseNetflixTop10(text("netflix-top10-global.tsv"))
    return { parser: "parseNetflixTop10 + netflixItems (every index entity tracked)", rows, output: netflixItems(rows, index, makeCtx()) }
  },
  "nws-alerts-den.json": () => ({ parser: "nwsAlertItems for Denver", output: nwsAlertItems(json("nws-alerts-den.json"), { code: "den", names: ["Denver"] }) }),
  "polymarket-politics.json": () => ({ parser: "polymarketMarkets", output: polymarketMarkets(json("polymarket-politics.json"), NOW) }),
  "rotowire-nfl.xml": () => {
    const parsed = parseFeed(text("rotowire-nfl.xml"))
    return { parser: "parseFeed + rotowire:nfl.refine", parsed, output: spec("rotowire:nfl").refine!(parsed, makeCtx()) }
  },
  "rt-violent-night-2.html": () => {
    const score = parseRtPage(text("rt-violent-night-2.html"))
    const { watcher, readings } = recordingWatcher()
    return {
      parser: "parseRtPage + rtItems for Violent Night 2, fresh watcher",
      score,
      output: rtItems({ key: "topic:violent-night-2", label: "Violent Night 2", url: "https://www.rottentomatoes.com/m/violent_night_2" }, score, watcher, NOW),
      readings,
    }
  },
  "scotus-slipopinion-26.html": () => ({ parser: "scotusItems", output: scotusItems(text("scotus-slipopinion-26.html")) }),
}

describe("contracts: parsed source fixtures", () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(NOW)
  })
  afterAll(() => {
    vi.useRealTimers()
  })

  const fixtures = readdirSync(DIR).sort()

  it("every fixture has a parser here", () => {
    const missing = fixtures.filter((f) => !(f in PARSERS))
    const stale = Object.keys(PARSERS).filter((f) => !fixtures.includes(f))
    if (missing.length || stale.length) throw new Error(`fixtures without a contract parser: ${missing.join(", ") || "none"}; parsers without a fixture: ${stale.join(", ") || "none"}`)
  })

  for (const name of Object.keys(PARSERS).sort()) {
    it(name, () => {
      const { parser, ...rest } = PARSERS[name]()
      matchJson(`parsed/${name}.json`, { fixture: name, parser, ...rest })
    })
  }

  it("no stale snapshots", () => checkNoOrphans("parsed", Object.keys(PARSERS).map((f) => `${f}.json`)))
})
