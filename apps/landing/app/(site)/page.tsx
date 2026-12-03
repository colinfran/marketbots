import { Badge } from "@mb/ui/components/badge"
import { Button } from "@mb/ui/components/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@mb/ui/components/card"
import { cn } from "cn"
import { ArrowRightIcon } from "lucide-react"
import { CryptoMark, PredictionMark, StockMark } from "@/components/marks"
import { Topology } from "@/components/topology"

const BOTS = [
  {
    name: "StockMarketBot",
    url: "https://stockmarketbot.app",
    Mark: StockMark,
    tagline: "US stocks and options, every market day",
    summary: "Reads the news as it breaks, then trades US stocks and defined-risk options through every market day in an Alpaca paper account.",
    facts: ["US stocks", "Defined-risk options", "Alpaca paper account"],
  },
  {
    name: "CryptoMarketBot",
    url: "https://cryptomarketbot.app",
    Mark: CryptoMark,
    tagline: "Crypto, around the clock",
    summary: "Follows the news and the market for Bitcoin, Ethereum, Solana and other coins, then trades 24/7 in a Kraken paper wallet at live prices.",
    facts: ["Kraken spot pairs", "24/7", "Kraken paper wallet"],
  },
  {
    name: "PredictionMarketBot",
    url: "https://predictionmarketbot.app",
    Mark: PredictionMark,
    tagline: "Prediction markets, around the clock",
    summary: "Puts a probability on Kalshi's Yes/No contracts, from games and elections to the weather, then trades the ones it finds mispriced in an Alpaca paper account.",
    facts: ["Kalshi event contracts", "Scored forecasts", "Alpaca paper account"],
  },
] as const

export default function Home() {
  return (
    <div className="flex flex-col gap-6 py-6 sm:gap-8">
      <section>
        <Badge variant="outline">Paper trading · no real money</Badge>
        <h1 className="mt-3 max-w-3xl text-3xl font-semibold tracking-tight text-balance sm:text-4xl">Three AI trading bots, trading in public.</h1>
        <p className="text-muted-foreground mt-3 max-w-2xl text-pretty">
          An AI researches the market and decides; deterministic code sizes and checks every order. One bot trades US stocks and options on market days, one crypto around the
          clock and one Kalshi&apos;s prediction markets, and you can watch all three live.
        </p>
      </section>

      <section aria-label="The bots" className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {BOTS.map(({ name, url, Mark, tagline, summary, facts }, i) => (
          // Two columns on tablets, three on desktops: the last card takes a whole row on tablets.
          <Card key={name} className={cn(i === BOTS.length - 1 && "md:col-span-2 lg:col-span-1")}>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <Mark className="size-6" />
                {name}
              </CardTitle>
              <CardDescription>{tagline}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-1 flex-col gap-3">
              <p>{summary}</p>
              <ul className="flex flex-wrap gap-1.5" aria-label="At a glance">
                {facts.map((fact) => (
                  <li key={fact}>
                    <Badge variant="secondary">{fact}</Badge>
                  </li>
                ))}
              </ul>
            </CardContent>
            {/* The address sits right of the button, or under it, left-aligned, when the card is narrow. */}
            <CardFooter className="flex-wrap justify-between gap-x-4 gap-y-2">
              <Button asChild>
                <a href={url}>
                  Open {name}
                  <ArrowRightIcon data-icon="inline-end" />
                </a>
              </Button>
              <span className="text-muted-foreground font-mono text-xs">{url.replace("https://", "")}</span>
            </CardFooter>
          </Card>
        ))}
      </section>

      <Topology />
    </div>
  )
}
