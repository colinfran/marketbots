import { oddsSources, polymarketMarkets as polymarketMarketsOf, type PmEvent } from "@mb/wire/sources/odds"

export { kalshiMarkets, swingItems } from "@mb/wire/sources/odds"

/**
 * Prediction-market odds swings on the shared source (@mb/wire/sources/odds): a liquid market's
 * probability moving at least `odds_swing_pts` points within an hour → `odds_swing`, market-wide.
 * Context for the agent (the policy never triggers on them): the bot's own markets' moves come from
 * its quotes loop, which knows what it holds.
 *
 *   odds:polymarket  Gamma events tagged `politics`, `elections` and `fed-rates`: elections,
 *                    nominations, cabinet and policy questions (no price bets, no sports)
 *   odds:kalshi      KXFED (the next two FOMC meetings), the 2028 nominations and winner
 *                    (KXPRESNOMD, KXPRESNOMR, KXPRESPERSON) and the monthly payrolls (KXPAYROLLS)
 */

const POLITICS = /\b(election|elected|nominee|nomination|primary|president|presidential|senate|house|governor|mayor|prime minister|chancellor|speaker|cabinet|secretary|impeach\w*|resign\w*|out as|fed|fomc|rate (cut|hike)s?|bps|tariffs?|shutdown|supreme court|pardon\w*|executive order|win|wins)\b/i
const NOT_POLITICS = /\b(price of|close (above|below)|above \$|below \$|market cap|largest company|bitcoin|ethereum|nfl|nba|nhl|mlb|super bowl|world cup|champions league|ufc|match|game \d)\b/i

const selects = (question: string) => POLITICS.test(question) && !NOT_POLITICS.test(question)

/** Liquid, open political and macro markets from Gamma events (an event listed under two tags counts once). */
export const polymarketMarkets = (events: PmEvent[], now: Date) => polymarketMarketsOf(events, now, selects)

/** Series read, and the open interest (contracts) a strike needs to count. */
export const KALSHI_SERIES = [
  { series: "KXFED", minOpenInterest: 10_000 },
  { series: "KXPRESNOMD", minOpenInterest: 25_000 },
  { series: "KXPRESNOMR", minOpenInterest: 25_000 },
  { series: "KXPRESPERSON", minOpenInterest: 25_000 },
  { series: "KXPAYROLLS", minOpenInterest: 5_000 },
] as const

export const ODDS_SOURCES = oddsSources({
  polymarket: {
    tags: [
      { slug: "politics", limit: 20 },
      { slug: "elections", limit: 20 },
      { slug: "fed-rates", limit: 10 },
    ],
    selects,
    note: "Polymarket Gamma: election, nomination, government and Fed markets (no price or sports bets), liquidity ≥ $25K and ≥ $5K traded in 24 h",
  },
  kalshi: { series: KALSHI_SERIES, note: "Kalshi KXFED (next two FOMC meetings), the 2028 nominations and winner, and payrolls; spread ≤ 10¢ and enough open interest" },
})
