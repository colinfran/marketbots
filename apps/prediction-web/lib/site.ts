import { pageMetadataFor } from "@mb/web-kit/metadata"

/** The production address, used when SITE_URL is unset (builds, tests). */
export const DEFAULT_SITE_URL = "https://predictionmarketbot.app"

/** A configured site URL as a canonical origin: trimmed, without trailing slashes; the production address when unset. */
export const siteOrigin = (configured: string | null | undefined) => (configured?.trim() || DEFAULT_SITE_URL).replace(/\/+$/, "")

/** Site identity used for SEO metadata, structured data, the sitemap and share images. */
export const site = {
  name: "PredictionMarketBot",
  /**
   * Canonical origin (SITE_URL, as the container gets it), read here rather than through lib/env so
   * this module stays importable without "server-only". Canonical URLs, the sitemap and share images
   * all hang off it.
   */
  url: siteOrigin(process.env.SITE_URL),
  title: "PredictionMarketBot: an AI prediction-market trading bot running on its own GPUs",
  tagline: "An AI that runs on its own hardware, prices Kalshi's Yes/No questions against sportsbooks, weather models and the news, and trades them with a $10,000 paper account, in public, live.",
  description:
    "PredictionMarketBot is an autonomous AI trading experiment by Colin Franceschini. It trades Kalshi's event contracts (sports, politics, economics, weather, entertainment, crypto) in a $10,000 Alpaca paper account: an edge core prices games from the sportsbook consensus, temperatures from weather ensembles and price levels from a volatility model, and an open-weight AI agent on the bot's own server reads the news and states its own probability. A forecast ledger scores every probability against the market's. Every decision, order and settlement streams live.",
  keywords: [
    "AI prediction market bot",
    "prediction market trading bot",
    "Kalshi trading bot",
    "Kalshi event contracts",
    "AI trading bot",
    "local LLM trading bot",
    "open-weight AI model",
    "sports betting model",
    "sportsbook consensus",
    "weather forecast markets",
    "forecast calibration",
    "Brier score",
    "Kelly criterion",
    "paper trading",
    "Alpaca paper trading",
    "autonomous trading agent",
    "LLM trading experiment",
    "Colin Franceschini",
  ],
  author: {
    name: "Colin Franceschini",
    url: "https://colinfran.com",
  },
  /** Default share image, rendered by app/opengraph-image.tsx. */
  ogImage: {
    url: "/opengraph-image",
    width: 1200,
    height: 630,
    alt: "PredictionMarketBot, created by Colin Franceschini",
  },
} as const

export { clip, jsonLd } from "@mb/web-kit/metadata"

/** Full per-page metadata (@mb/web-kit/metadata), with this site's name, author and default share image. */
export const pageMetadata = pageMetadataFor(site)
