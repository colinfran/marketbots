import type { Site } from "@mb/web-kit/metadata"

/** Site identity used for SEO metadata, structured data, the sitemap and share images. */
export const site = {
  name: "Marketbots",
  url: "https://marketbots.vercel.app",
  title: "Marketbots: three AI trading bots, trading in public",
  tagline:
    "Three autonomous AI paper-trading bots: one for US stocks and options, one for crypto and one for Kalshi prediction markets. Every decision and trade is published live.",
  description:
    "Marketbots is an autonomous AI trading experiment by Colin Franceschini. StockMarketBot trades US stocks and defined-risk options on market days in an Alpaca paper account; CryptoMarketBot trades crypto 24/7 in a Kraken paper wallet; PredictionMarketBot trades Kalshi's Yes/No event contracts in an Alpaca paper account and scores every forecast after the market resolves. An AI researches and decides, a risk engine checks every order, and every trade is published live.",
  keywords: [
    "AI trading bot",
    "AI crypto trading bot",
    "AI stock trading bot",
    "AI prediction market bot",
    "prediction markets",
    "Kalshi",
    "event contracts",
    "paper trading",
    "algorithmic trading",
    "autonomous trading agent",
    "LLM trading experiment",
    "CryptoMarketBot",
    "StockMarketBot",
    "PredictionMarketBot",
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
    alt: "Marketbots, created by Colin Franceschini",
  },
} as const satisfies Site

export { jsonLd } from "@mb/web-kit/metadata"
