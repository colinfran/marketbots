import type { Logger } from "@mb/engine-kit/log"
import type { FeedHealth } from "@mb/prediction-core/db"
import { type FairValue, type MarketDoc, yesMid } from "@mb/prediction-core/markets"
import type { Settings } from "@mb/prediction-core/settings"
import { EspnFeed } from "../feeds/espn"
import type { Fetch } from "../feeds/feed"
import { KrakenFeed } from "../feeds/kraken"
import { NwsFeed } from "../feeds/nws"
import { type KeyValueStore, OddsApiFeed } from "../feeds/odds-api"
import { OpenMeteoFeed } from "../feeds/open-meteo"
import { YahooFeed } from "../feeds/yahoo"
import { LevelsModel, type LevelSpec, parseLevelMarket, yahooTrading } from "./levels"
import { parseSportsMarket, SportsModel, type SportsSpec } from "./sports"
import { isRainMarket, parseWeatherMarket, WeatherModel, type WeatherSpec } from "./weather"

/**
 * The edge core's fair values (docs/plans/PREDICTION.md §3.1–3.3, §4.4): three models and the
 * public feeds behind them, fetched in the background and only for what the universe needs.
 *
 *   const fairValues = new FairValues({ request: requestText, log, settings: () => settings.current, env, cache })
 *   fairValues.start()                       // after boot; stop() on shutdown
 *   fairValues.want(universeMarkets, held)   // after each universe refresh (held: tickers of held markets)
 *   fairValues.price(market)                 // per market, any time: cached data only, synchronous
 *   fairValues.inPlay(market)                // a sports market's game has started (null: unknown)
 *   fairValues.explain(market)               // what the model knows, for the agent's tools
 *
 * A failing feed only nulls its own model's values; `health()` reports each feed for the heartbeat.
 */

export type Spec = SportsSpec | WeatherSpec | LevelSpec

export type FairValuesDeps = {
  /** The engine's `requestText` (headers are needed for The Odds API's credit count). */
  request: Fetch
  log: Logger
  settings: () => Settings
  env: { ODDS_API_KEY?: string | null }
  now?: () => Date
  /** Optional persistence for The Odds API's daily spend and last pulls (survives restarts); e.g. the `cache` collection. */
  cache?: KeyValueStore
}

/** Which model, if any, a market belongs to (cheap: series lookups and a few regexes). */
export const specOf = (m: MarketDoc): Spec | null => parseLevelMarket(m) ?? parseWeatherMarket(m) ?? parseSportsMarket(m)

const TICK_MS = 5_000

/** A value 30 points or more from the market's midpoint is more often a mapping mistake than an edge: less trust. */
export const distrustFar = (fv: FairValue, m: Pick<MarketDoc, "yes_bid" | "yes_ask" | "last">): FairValue => {
  const mid = yesMid(m)
  if (mid === null || Math.abs(mid - fv.p_yes) <= 0.3) return fv
  return { ...fv, confidence: Math.round(fv.confidence * 0.7 * 100) / 100, inputs: { ...fv.inputs, far_from_market: Math.round((fv.p_yes - mid) * 100) / 100 } }
}

export class FairValues {
  readonly espn: EspnFeed
  readonly odds: OddsApiFeed
  readonly openMeteo: OpenMeteoFeed
  readonly nws: NwsFeed
  readonly kraken: KrakenFeed
  readonly yahoo: YahooFeed
  readonly sports: SportsModel
  readonly weather: WeatherModel
  readonly levels: LevelsModel
  private readonly specs = new Map<string, Spec | null>()
  private held = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private readonly busy = new Set<string>()
  private readonly now: () => Date

  constructor(private readonly d: FairValuesDeps) {
    this.now = d.now ?? (() => new Date())
    const log = d.log.child({ component: "models" })
    this.espn = new EspnFeed(d.request, log)
    this.odds = new OddsApiFeed({
      request: d.request,
      log,
      key: d.env.ODDS_API_KEY || null,
      dailyCredits: () => d.settings().models.sports.odds_api_daily_credits,
      spreadsAndTotals: () => d.settings().models.sports.spreads_and_totals,
      store: d.cache,
    })
    this.openMeteo = new OpenMeteoFeed(d.request, log)
    this.nws = new NwsFeed(d.request, log)
    this.kraken = new KrakenFeed(d.request, log)
    this.yahoo = new YahooFeed(d.request, log, yahooTrading)
    this.sports = new SportsModel(this.espn, this.odds, d.settings)
    this.weather = new WeatherModel(this.openMeteo, this.nws, d.settings)
    this.levels = new LevelsModel(this.kraken, this.yahoo, d.settings)
  }

  start() {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), TICK_MS)
    this.timer.unref()
    void this.tick()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * One round of every feed's due requests (each feed paces itself). A feed still busy with its
   * last round is skipped, so a slow one never holds the others up. Resolves when the round's
   * requests are done (tests and the live check await it).
   */
  async tick() {
    const now = this.now()
    const m = this.d.settings().models
    const feeds: [string, boolean, { tick(now: Date): Promise<void> }][] = [
      ["espn", m.sports.enabled, this.espn],
      ["odds_api", m.sports.enabled, this.odds],
      ["open_meteo", m.weather.enabled, this.openMeteo],
      ["nws", m.weather.enabled, this.nws],
      ["kraken", m.levels.enabled, this.kraken],
      ["yahoo", m.levels.enabled, this.yahoo],
    ]
    const runs: Promise<void>[] = []
    for (const [name, on, feed] of feeds) {
      if (!on || this.busy.has(name)) continue
      this.busy.add(name)
      runs.push(
        feed
          .tick(now)
          .catch((error: unknown) => this.d.log.warn("model feed tick failed", { feed: name, error }))
          .finally(() => this.busy.delete(name)),
      )
    }
    await Promise.all(runs)
  }

  private spec(m: MarketDoc): Spec | null {
    let s = this.specs.get(m._id)
    if (s === undefined) {
      s = specOf(m)
      if (this.specs.size > 100_000) this.specs.clear()
      this.specs.set(m._id, s)
    }
    return s
  }

  /** Tells the feeds what the universe needs: leagues and dates, stations, assets. `held` are the tickers the bot holds. */
  want(markets: MarketDoc[], held: string[] = []) {
    const now = this.now()
    this.specs.clear()
    this.held = new Set(held)
    const sports: SportsSpec[] = []
    const weather: WeatherSpec[] = []
    const levels: LevelSpec[] = []
    for (const m of markets) {
      const s = this.spec(m)
      if (!s) continue
      if (s.model === "sports") sports.push(s)
      else if (s.model === "weather") weather.push(s)
      else levels.push(s)
    }
    const sw = this.sports.wants(sports)
    this.espn.want(sw.boards)
    this.odds.want(sw.oddsLeagues)
    const ww = this.weather.wants(weather, now)
    this.openMeteo.want(ww.points)
    this.nws.want(ww.stations)
    const lw = this.levels.wants(levels)
    this.kraken.want(lw.kraken)
    this.yahoo.want(lw.yahoo)
  }

  /** The model's fair value from cached feed data, or null (no model, no data, or the model is off). */
  price(m: MarketDoc, now: Date = this.now()): FairValue | null {
    const s = this.spec(m)
    if (!s) return null
    try {
      const fv = s.model === "sports" ? this.sports.price(m, s, now, this.held.has(m._id)) : s.model === "weather" ? this.weather.price(s, now) : this.levels.price(s, now)
      return fv ? distrustFar(fv, m) : null
    } catch (error) {
      this.d.log.warn("model price failed", { ticker: m._id, error })
      return null
    }
  }

  /** Whether a sports market's game has started (null: not a sports market, or no game matched). For the in-play entry check. */
  inPlay(m: MarketDoc, now: Date = this.now()): boolean | null {
    const s = this.spec(m)
    return s?.model === "sports" ? this.sports.inPlay(m, s, now) : null
  }

  /** What the model knows about a market's game, station or asset, for the agent's tools. */
  explain(m: MarketDoc): string | null {
    const now = this.now()
    const s = this.spec(m)
    if (!s) return isRainMarket(m.series_ticker) ? "Rain markets have no model (ensemble rain probabilities are poorly calibrated); judge them from the forecasts." : null
    if (s.model === "sports") return this.sports.explain(m, s, now)
    if (s.model === "weather") return this.weather.explain(s, now)
    return this.levels.explain(s, now)
  }

  health(): Record<string, FeedHealth> {
    const m = this.d.settings().models
    const off = (on: boolean, h: FeedHealth): FeedHealth => (on ? h : { ...h, state: "disabled", detail: "model switched off" })
    return {
      espn: off(m.sports.enabled, this.espn.status.health()),
      odds_api: off(m.sports.enabled, this.odds.status.health()),
      open_meteo: off(m.weather.enabled, this.openMeteo.status.health()),
      nws: off(m.weather.enabled, this.nws.status.health()),
      kraken: off(m.levels.enabled, this.kraken.status.health()),
      yahoo: off(m.levels.enabled, this.yahoo.status.health()),
    }
  }
}
