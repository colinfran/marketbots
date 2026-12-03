import type { WireCategory } from "@mb/prediction-core/wire"
import { sharedCatalog } from "@mb/wire/catalog"
import { blueskySpec } from "@mb/wire/sources/bluesky"
import type { EntityIndex } from "./entities"
import { attentionSpec } from "./sources/attention"
import { AAA_SOURCE } from "./sources/economy"
import { netflixSpec, rtSpec } from "./sources/entertainment"
import { LAUNCH_SOURCE } from "./sources/launches"
import { ODDS_SOURCES } from "./sources/odds"
import { POLITICS_FEEDS, SCOTUS_SOURCE } from "./sources/politics"
import { espnNewsSpecs, espnScoreboardsSpec, rotowireSpecs } from "./sources/sports"
import { forecastSpec, NHC_FEEDS, NWS_ALERTS_SOURCE, type ForecastReading } from "./sources/weather"
import type { SourceSpec } from "./types"

export type { ForecastReading } from "./sources/weather"

/**
 * PredictionMarketBot's news sources (docs/plans/PREDICTION.md §5.2). Free only; nothing here needs
 * a key. Each entry is isolated: a broken one only degrades itself.
 *
 * What main.ts hands the catalog:
 *
 *   index      the EntityIndex the engine refreshes after every universe refresh
 *              (`index.setMarkets(...)`): sources read entity names from it (ESPN's tags, the
 *              Google News queries, Wikipedia articles) and the films of open KXRT markets.
 *   forecasts  optional: the weather model's forecast highs and lows per city and day
 *              (ForecastReading, city as an entity key `city:den`); with it the catalog adds
 *              `nws:forecasts`, which reports a 2°F move within 12 hours as `forecast_change`.
 *
 * Every URL was fetched from the server on 2026-12-02 with the engine's User-Agent. Left out:
 * the SEC feeds (the plan: the shared SEC rate limit is split between the other two bots, and filings
 * don't move these markets); Kalshi's status page (status.kalshi.com did not answer); ESPN's NASCAR
 * news (an empty list); Rotten Tomatoes' search (robots.txt disallows it; film pages are found by
 * slug instead); The Odds API (its credits are the sports model's, src/models).
 */
export type CatalogDeps = {
  index: EntityIndex
  forecasts?: () => ForecastReading[]
}

/** The shared government and macro feeds, filed under the prediction bot's categories (no SEC feeds). */
const SHARED = sharedCatalog<WireCategory>({
  "gov:doj": "legal_ruling",
  "gov:ofac": "policy_statement",
  "gov:fed": "macro_release",
  "gov:whitehouse": "policy_statement",
})

const rss = (id: string, url: string, interval_s: number, tier: SourceSpec["tier"], extra: Partial<SourceSpec> = {}): SourceSpec => ({ id, kind: "rss", url, interval_s, tier, default_enabled: true, ...extra })

/**
 * Bluesky accounts: stock's politics outlets (politico, axios, semafor, apnews) plus the other
 * national desks, two election desks (Decision Desk HQ, the Cook Political Report) and the sports
 * and entertainment trades. Handles resolved and profiles checked 2026-12-02.
 */
const BLUESKY_ACCOUNTS = [
  "politico.com",
  "axios.com",
  "semafor.com",
  "apnews.com",
  "reuters.com",
  "nytimes.com",
  "npr.org",
  "thehill.com",
  "cnn.com",
  "nbcnews.com",
  "cbsnews.com",
  "decisiondeskhq.bsky.social",
  "cookpolitical.com",
  "espn.com",
  "theathletic.com",
  "variety.com",
  "deadline.com",
  "billboard.com",
]
/** Outlets post about everything: only posts about what these markets settle on go further (the relevance filter still applies). */
const BLUESKY_KEYWORDS =
  /\b(trump|vance|white house|congress|senate|house|speaker|election|elected|primary|runoff|nominee|nomination|poll|governor|mayor|supreme court|ruling|indict\w*|pardon\w*|executive order|tariffs?|shutdown|fed|fomc|cpi|jobs report|injur\w*|ruled out|questionable|suspend\w*|traded|signs|lineup|starting|coach|fired|wins|beat|final|box office|rotten tomatoes|trailer|grammy|oscar|golden globe|billboard|netflix|album|launch|hurricane|winter storm|blizzard)\b/i

const NEWS_FEEDS: SourceSpec[] = [
  rss("rss:cbssports", "https://www.cbssports.com/rss/headlines/", 180, 2),
  rss("rss:yahoo_sports", "https://sports.yahoo.com/rss/", 300, 2),
  rss("rss:hltv", "https://www.hltv.org/rss/news", 300, 2, { note: "HLTV news (Counter-Strike 2)" }),
]

const ENTERTAINMENT_FEEDS: SourceSpec[] = [
  rss("rss:variety", "https://variety.com/feed/", 300, 2),
  rss("rss:thr", "https://www.hollywoodreporter.com/feed/", 300, 2),
  rss("rss:deadline", "https://deadline.com/feed/", 300, 2),
  rss("rss:billboard", "https://www.billboard.com/feed/", 600, 2),
]

const TECH_FEEDS: SourceSpec[] = [
  rss("rss:theverge", "https://www.theverge.com/rss/index.xml", 600, 2),
  rss("rss:techcrunch", "https://techcrunch.com/feed/", 600, 2),
  rss("rss:arstechnica", "https://feeds.arstechnica.com/arstechnica/index", 600, 2),
]

/** The catalog main.ts hands the Wire (order is part of its behavior: the contract snapshot lists it). */
export const buildCatalog = (deps: CatalogDeps): SourceSpec[] => {
  const { index } = deps
  return [
    // ── Government, central banks, macro (tier 1) ───────────────────────────
    SHARED["gov:whitehouse"],
    SHARED["gov:doj"],
    SHARED["gov:ofac"],
    SHARED["gov:fed"],
    SHARED.truth_social,
    SHARED.macro_ff,
    SHARED["cb:ecb"],
    SHARED["cb:boe"],
    SHARED["cb:boj"],
    SHARED.macro_actuals,
    SCOTUS_SOURCE,
    AAA_SOURCE,

    // ── Politics outlets and social (tier 2–3) ────────────────────────────────
    ...POLITICS_FEEDS.map(([id, url, interval]) => rss(id, url, interval, 2)),
    blueskySpec({ accounts: BLUESKY_ACCOUNTS, keywords: BLUESKY_KEYWORDS }),

    // ── Prediction-market odds (context) ──────────────────────────────────────
    ...ODDS_SOURCES,

    // ── Sports ───────────────────────────────────────────────────────────────
    ...espnNewsSpecs(index),
    espnScoreboardsSpec(index),
    ...rotowireSpecs(),
    ...NEWS_FEEDS,

    // ── Weather ──────────────────────────────────────────────────────────────
    NWS_ALERTS_SOURCE,
    ...(deps.forecasts ? [forecastSpec(deps.forecasts)] : []),
    ...NHC_FEEDS.map(([id, url]) => rss(id, url, 600, 1, { category_hint: "weather_alert", note: "National Hurricane Center advisories (empty between storms)" })),

    // ── Entertainment ────────────────────────────────────────────────────────
    ...ENTERTAINMENT_FEEDS,
    rtSpec(index),
    netflixSpec(index),

    // ── Science and technology ───────────────────────────────────────────────
    ...TECH_FEEDS,
    LAUNCH_SOURCE,

    // ── Venue ────────────────────────────────────────────────────────────────
    { id: "status:alpaca", kind: "statuspage", url: "https://status.alpaca.markets/api/v2/summary.json", interval_s: 120, tier: 1, wire_kind: "venue", default_enabled: true, note: "Alpaca's status page: the broker the bot trades through" },

    // ── Per-entity coverage for what the bot holds and watches (tier 3) ─────
    rss("persymbol:gnews", "https://news.google.com/rss", 30, 3, {
      symbols: "held+focus",
      note: "Google News search for each held or watched entity's name, last hour, round-robin",
      urlFor: (entity) => `https://news.google.com/rss/search?q=${encodeURIComponent(`"${index.label(entity) ?? entity.split(":").pop()!.replace(/-/g, " ")}"`)}+when:1h&hl=en-US&gl=US&ceid=US:en`,
    }),
    attentionSpec(index),
  ]
}
