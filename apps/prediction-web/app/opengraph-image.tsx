import { OG_SIZE, ogCard } from "@/lib/og"
import { site } from "@/lib/site"

export const alt = site.ogImage.alt
export const size = OG_SIZE
export const contentType = "image/png"

export default function Image() {
  return ogCard({
    eyebrow: "AI prediction markets · Kalshi",
    title: "An AI on its own GPUs that prices Yes/No questions and trades them, in public.",
    subtitle: "Sportsbook lines, weather ensembles and a volatility model set fair values, an AI agent reads the news, and a forecast ledger scores every probability.",
  })
}
