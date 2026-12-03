import { AiCallLog } from "@mb/engine-kit/ai/call-log"
import { startModelFeed } from "@mb/engine-kit/ai/feed"
import { bootstrap } from "@mb/engine-kit/bootstrap"
import { HistoryStore } from "@mb/history/store"
import { marketDay } from "@mb/prediction-core/time"
import { localResearcher } from "@mb/wire/research/local"
import { Alerts } from "./alerts"
import { createAlpaca } from "./alpaca/client"
import { TradeStream } from "./alpaca/trade-stream"
import { EventBus } from "./bus/event-bus"
import { connectDatabase } from "./db/mongo"
import { Engine, ENGINE_VERSION } from "./engine"
import { hasBroker, loadEnv, secretValues, wireEnv } from "./env"
import { kalshiBackfillJob } from "./history/backfill"
import { createKalshi } from "./kalshi/client"
import { Quotes } from "./market/quotes"
import { Universe } from "./market/universe"
import { FairValues } from "./models/index"
import { loadSettings } from "./state/stores"
import { StreamServer } from "./stream/server"
import { DEFAULT_USER_AGENT, requestText } from "./util/http"
import { buildCatalog, type ForecastReading } from "./wire/catalog"
import { entitiesOf, EntityIndex } from "./wire/entities"
import { createPredictionAgent } from "./agent"
import { predictionLexicon } from "./wire/lexicon"
import { Wire } from "./wire/wire"

/**
 * Engine entry point: the shared boot order and graceful shutdown (@mb/engine-kit/bootstrap) with
 * the prediction bot's own wiring. After the stream server is up: Alpaca (REST and trade updates,
 * only with the bot's keys: without them everything runs but trading), Kalshi's public data, the
 * universe and the watch set's quotes, the models and their feeds, the live model feed, the news
 * engine (its symbols are the universe's entities) and the history store (with Kalshi's candles as
 * its backfill). The agent layer plugs in through `createAgent` (src/agent).
 */

const DAY_MS = 86_400_000

void bootstrap({
  name: "PredictionMarketBot",
  version: ENGINE_VERSION,
  loadEnv,
  secretValues,
  startFields: (env) => ({ broker: hasBroker(env) ? "alpaca paper" : "none (no keys: no trading)" }),
  connectDatabase,
  EventBus,
  loadSettings,
  Alerts,
  StreamServer,
  assemble: async ({ env, log, db, bus, settings, state, alerts, stream }) => {
    let engine: Engine | null = null
    const creds = hasBroker(env) ? { keyId: env.ALPACA_API_KEY!, secret: env.ALPACA_SECRET_KEY! } : null
    const alpaca = creds ? createAlpaca(creds, (h) => engine?.onRestHealth(h)) : null
    const kalshi = createKalshi({ onHealth: (h) => engine?.onKalshiHealth(h) })
    const tradeStream = creds
      ? new TradeStream(creds, log.child({ component: "trade-stream" }), {
          onUpdate: (u) => engine?.onTradeUpdate(u),
          onState: (connected, reason) =>
            connected
              ? bus.emit("broker.connected", { channel: "trade_updates" }, { summary: "Alpaca trade updates connected", level: "debug" })
              : bus.emit("broker.disconnected", { channel: "trade_updates", reason }, { summary: `Alpaca trade updates disconnected (${reason})`, level: "warn" }),
        })
      : null
    // The history store (docs/plans/LOCAL-AI.md §6): the watch set's 1-minute bars, Kalshi's candles
    // for held and traded markets, and the news archive.
    const history = env.HISTORY_URL ? new HistoryStore({ url: env.HISTORY_URL, log: log.child({ component: "history" }), col: db.col }) : null

    // The models' feeds keep their small state (The Odds API's daily spend) in `cache` as "feeds:<name>".
    const feedCache = {
      get: async (key: string) => (await db.col.cache.findOne({ _id: `feeds:${key}` }))?.data ?? null,
      set: async (key: string, value: unknown) => {
        await db.col.cache.updateOne({ _id: `feeds:${key}` }, { $set: { data: value, fetched_at: new Date(), expires_at: new Date(Date.now() + 7 * DAY_MS) } }, { upsert: true })
      },
    }
    const models = new FairValues({ request: requestText, log, settings: () => settings.current, env: { ODDS_API_KEY: env.ODDS_API_KEY }, cache: feedCache })
    const entityIndex = new EntityIndex()
    const universe = new Universe({
      kalshi,
      alpacaSeries: alpaca ? async () => (await alpaca.listSeries()).map((s) => s.symbol) : null,
      col: db.col,
      bus,
      log: log.child({ component: "universe" }),
      settings: () => settings.current,
      entitiesOf,
      entityIndex,
      models,
      tracked: () => engine?.trackedTickers() ?? [],
      held: () => engine?.held() ?? [],
    })
    const quotes = new Quotes({
      kalshi,
      universe,
      col: db.col,
      bus,
      log: log.child({ component: "quotes" }),
      settings: () => settings.current,
      watch: () => engine?.watchSources() ?? { held: [], ordered: [], watched: [] },
      bars: history?.bars ?? null,
    })

    const calls = new AiCallLog(db.col, marketDay)
    // The live model feed: every model call streams its text to the dashboard (owner-only unless agent.public_thinking).
    const feed = startModelFeed({ bus, stream, llmUrl: env.LLM_URL, visibility: () => (settings.current.agent.public_thinking ? "public" : "owner") })
    // The agent's web research (its research tool): our search service's free engines and the scraper, read by the local model.
    const research =
      env.LLM_URL && env.SEARCH_URL
        ? localResearcher({
            request: requestText,
            env: { LLM_URL: env.LLM_URL, SEARCH_URL: env.SEARCH_URL, SCRAPER_URL: env.SCRAPER_URL },
            client: "prediction",
            log: log.child({ component: "research" }),
            models: feed.models,
          })
        : null

    // The weather model's forecast highs and lows, for the news engine's `forecast_change` items, once the models expose them.
    const readings = (models as { forecastReadings?: () => ForecastReading[] }).forecastReadings
    const forecastReadings = readings ? () => readings.call(models) : undefined
    const wire = new Wire({
      col: db.col,
      bus,
      log: log.child({ component: "wire" }),
      settings: () => settings.current.wire,
      catalog: buildCatalog({ index: entityIndex, forecasts: forecastReadings }),
      lexicon: predictionLexicon(entityIndex),
      env: wireEnv(env),
      // Entity keys, not tickers: the universe's, the held markets' and the agent's watches'.
      symbols: () => engine?.wireSymbols() ?? { universe: [], held: [], focus: [] },
      // Entities have no single price; the moves the agent watches are the markets' (the watch set).
      price: () => null,
      userAgent: DEFAULT_USER_AGENT,
      models: feed.models,
    })

    if (history) {
      history.addJob(kalshiBackfillJob({ kalshi, markets: () => engine?.backfillMarkets() ?? [] }))
      history.start()
    }
    engine = new Engine({
      env,
      log,
      db,
      bus,
      settings,
      state,
      alpaca,
      kalshi,
      tradeStream,
      universe,
      quotes,
      models,
      calls,
      alerts,
      stream,
      wire,
      entities: entityIndex,
      history,
      feed: feed.models,
      research,
      // The agent layer (src/agent): prompt, tools, observations, its execution adapter.
      createAgent: createPredictionAgent,
    })
    return {
      engine,
      stop: () => {
        feed.stop()
        void history?.stop()
      },
    }
  },
})
