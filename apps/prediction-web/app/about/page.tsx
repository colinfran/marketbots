import { CATEGORY_LABEL } from "@mb/prediction-core/markets"
import type { Metadata } from "next"
import Link from "next/link"
import { Card, CardContent, CardHeader, CardTitle } from "@mb/ui/components/card"
import { PageHeader } from "@/components/bits"
import { price, usd } from "@/lib/format"
import { getSettings } from "@/lib/queries"
import { pageMetadata } from "@/lib/site"

export const metadata: Metadata = pageMetadata({
  title: "How the AI prediction-market bot works",
  description:
    "How PredictionMarketBot works: it trades Kalshi's Yes/No event contracts with a $10,000 paper account. An edge core prices games, temperatures and price levels with three models, an AI agent on an open-weight model on our own server reads the news, code sizes every trade by Kelly and checks it against the risk rules, and a forecast ledger scores every probability against the market's. Built by Colin Franceschini.",
  path: "/about",
})

export default async function AboutPage() {
  const settings = await getSettings()
  const r = settings.risk
  const e = settings.edge
  const x = settings.exit
  const c = settings.core
  const m = settings.models
  const u = settings.universe
  const a = settings.agent
  const env = a.envelope
  const off = (on: boolean) => (on ? "" : " (switched off now)")

  const models = [
    {
      title: "Sportsbook consensus",
      when: `Game winners, spreads and totals${off(m.sports.enabled)}`,
      body: `Sportsbooks set sharp lines on games. The model takes DraftKings' moneyline from ESPN's public scoreboards (and The Odds API where ESPN has none), removes the bookmaker's margin, and compares that probability with Kalshi's price. Spreads and totals use a normal distribution around the book's line with each sport's spread of results, at lower confidence${m.sports.spreads_and_totals ? "" : " (switched off now)"}. Games are matched by the teams and the start time. ${m.sports.in_play_entries ? "It may also enter once a game has started." : "No new entries once a game has started: prices move faster in play than the bot's polls."}`,
    },
    {
      title: "Weather ensemble",
      when: `Daily highs, lows and rain in about 20 cities${off(m.weather.enabled)}`,
      body: "Open-Meteo's ensemble gives 82 forecasts per place (GFS's 31 members and ECMWF's 51); the model recentres them on a blend of their mean and the National Weather Service's forecast, widens them by each station's recent forecast error, and reads off the probability of each temperature bracket. These markets trade most in the last day, when forecasts are sharpest.",
    },
    {
      title: "Volatility model",
      when: `Bitcoin, Ethereum, the S&P 500, the Nasdaq-100, gold${off(m.levels.enabled)}`,
      body: `"Bitcoin above $X at 5 pm ET" is a digital option: with the spot price (Kraken's public ticker, Yahoo's index quotes) and its volatility over the last day (never below ${m.levels.crypto_vol_floor_pct}% a year for crypto, ${m.levels.index_vol_floor_pct}% for indices), the fair probability is the lognormal chance of finishing beyond the strike.${m.levels.index_entries ? "" : " For now the core trades it on crypto only: on the S&P 500 and the Nasdaq-100 its first week lost (3 of 26 positions won), so their forecasts are scored against the market before it trades them again."}`,
    },
  ]

  const rules = [
    `Sizing is fractional Kelly: a trade stakes ${r.kelly_fraction} ×(probability − price) / (1 − price) of equity, capped at ${r.max_position_pct}% of equity per market, ${r.max_event_pct}% per event (a game's winner, spread and total together) and ${r.max_category_pct}% per category, with ${r.cash_reserve_pct}% always kept in cash and at most ${r.max_open_positions} positions open. Half Kelly is aggressive on purpose; quarter Kelly is the usual cautious choice.`,
    `Every edge is counted after costs: buying Yes costs the ask plus $0.02 a contract in fees (Kalshi's cent and Alpaca's), buying No costs 1 − the bid plus the same. The core enters from ${price(e.core_min)} of edge, the agent from ${price(e.agent_min)} against its own probability; a model edge above ${price(e.review_above)} usually means the model missed something, so it goes to the agent instead.`,
    `Only prices from ${price(r.min_price)} to ${price(r.max_price)}, spreads up to ${price(r.max_spread)}, and markets ${r.min_minutes_to_close} minutes to ${r.max_days_to_close} days from their close. Alpaca's own quote must agree with Kalshi's within ${price(r.quote_tolerance)} before an order goes out.`,
    `Alpaca's paper fills ignore the order book's depth (any size fills at the best price), so the bot never takes more than ${r.max_book_take_pct}% of the contracts Kalshi shows at its price: paper results stay close to what live trading could do.`,
    `Orders are limits at the touch, immediate or cancel: they fill now at that price or not at all. Every position is held until its market settles, whatever the price does (no take-profits, no stops)${x.cut_losses ? `, unless its market all but rules it out: once its side is bid at ${price(x.max_bid)} or less and at ${Math.round(x.max_share_of_cost * 100)}% of its cost or less for ${x.confirm_minutes} minutes, the bot sells it for what's left (at least ${price(x.min_recovery)} a contract after the fee) rather than hold it to $0, and never buys that market again` : ""}. The owner can also close a position.`,
    `A New York day's loss of ${r.max_daily_loss_pct}% stops new entries for the rest of the day. The worst a position can do is lose what it cost: there is no margin and no shorting (No is bought, not sold short).`,
    `The agent has limits of its own: ${env.entries_per_day} new positions a day and ${env.entries_per_hour} an hour, ${env.max_open_positions} open positions it opened, at most 4 new positions per wake-up, one action per market every ${env.symbol_action_minutes} minutes. Its stake scales with its conviction, from 0.75× to 1.25× the core's.`,
    "Circuit breakers for extreme cases: the account 20% below its peak since the agent took over (or was last resumed) pauses new entries for 24 h, when they resume by themselves (the owner can resume them sooner); a slow model or a run of invalid answers pauses the agent's entries while it lasts. Positions already held wait for their settlement either way.",
  ]

  const categories = u.categories.map((x) => CATEGORY_LABEL[x] ?? x).join(", ")

  return (
    <div className="space-y-8">
      <PageHeader
        title="How it works"
        description="An experiment in whether code and an AI agent running on our own hardware can price Yes/No questions better than the market, and make money on the difference."
      />
      {a.level !== "on" && (
        <p className="text-muted-foreground rounded-lg border px-4 py-3 text-sm leading-relaxed">Right now the agent isn&apos;t trading: it&apos;s switched off until the owner turns it back on.</p>
      )}

      <section>
        <h2 className="mb-3 text-base font-semibold">What it trades</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          Kalshi&apos;s event contracts: questions like &ldquo;Will the Chiefs beat the Rams?&rdquo;, &ldquo;Will Denver&apos;s high be 72° to 73° tomorrow?&rdquo; or &ldquo;Bitcoin above
          $100,000 at 5 pm ET?&rdquo;. A Yes contract pays $1.00 if the answer is yes and nothing otherwise, so its price is the market&apos;s probability: 46¢ means 46%. A No
          contract costs about 1 − the Yes price and pays if the answer is no. The bot buys either side through Alpaca&apos;s Trading API, in its own paper account that started
          with {usd(settings.account.starting_capital, { whole: true })} of fake money.
        </p>
        <p className="text-muted-foreground mt-3 text-sm leading-relaxed">
          <span className="text-foreground font-medium">The universe</span>: every 10 minutes the engine reads Kalshi&apos;s whole open-market list (about 61,000 markets, leaving
          out multi-leg parlays) and keeps what it may trade: {categories}; at least {u.min_volume_24h} contracts traded in a day or {u.min_open_interest.toLocaleString("en-US")}{" "}
          open; a two-sided quote. Its quotes are polled every 15 seconds for the markets that matter (held ones, open orders, the agent&apos;s watches, live model edges, the
          busiest). See{" "}
          <Link href="/markets" className="underline underline-offset-2">
            Markets
          </Link>
          .
        </p>
      </section>

      <section>
        <h2 className="mb-3 text-base font-semibold">Two deciders</h2>
        <p className="text-muted-foreground mb-3 text-sm leading-relaxed">
          Prediction markets are close to efficient on busy questions, so an edge needs either a model that prices a question better than the crowd or news the price hasn&apos;t
          absorbed yet. The bot has one decider for each.
        </p>
        <p className="text-muted-foreground mb-3 text-sm leading-relaxed">
          <span className="text-foreground font-medium">The edge core</span> (rules, once a minute{off(c.enabled)}): for every market one of its three models covers, it computes a
          fair probability and the model&apos;s confidence (at least {Math.round(c.min_confidence * 100)}% to act), then the edge of buying each side after fees, and enters when
          the edge is big enough and every limit allows it. It holds up to {c.max_positions} positions.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          {models.map((x) => (
            <Card key={x.title} className="gap-2">
              <CardHeader>
                <p className="text-muted-foreground text-xs">{x.when}</p>
                <CardTitle className="text-base">{x.title}</CardTitle>
              </CardHeader>
              <CardContent className="text-muted-foreground text-sm leading-relaxed">{x.body}</CardContent>
            </Card>
          ))}
        </div>
        <p className="text-muted-foreground mt-4 text-sm leading-relaxed">
          <span className="text-foreground font-medium">The agent</span> handles everything news-driven: injuries and lineups, polls and rulings, the Fed and data releases,
          box office and launches. It runs on an open-weight model ({a.model}) on two graphics cards in the server that runs the bot: no AI service and no per-call cost. Code
          wakes it when news names a market it might trade, a model finds an edge it won&apos;t take alone, or one of its own watches fires; every{" "}
          {settings.schedule.digest_hours} hours it also gets a digest of busy
          markets no model covers. It looks things up one step at a time (its book, a market&apos;s rules, prices and order book, sportsbook lines, scoreboards, weather
          forecasts, the news, its past decisions) and answers with buys, each with its own probability. It is asked for calibrated probabilities: base rates first, the
          market&apos;s price as the starting point, and action only on evidence the price hasn&apos;t absorbed. Every step streams to the{" "}
          <Link href="/agent" className="underline underline-offset-2">
            Agent
          </Link>{" "}
          page as it happens.
        </p>
      </section>

      <section>
        <h2 className="mb-3 text-base font-semibold">Rules enforced in code</h2>
        <ul className="text-muted-foreground list-disc space-y-2 pl-5 text-sm leading-relaxed">
          {rules.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </section>

      <section>
        <h2 className="mb-3 text-base font-semibold">Settlement</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          Each minute the engine checks its held markets on Kalshi. When one settles, it books the payout ($1 a contract on the winning side, nothing on the losing one), records
          the position&apos;s P&L and posts it. Alpaca closes the position by itself and pays the cash up to a day later, so the books use Kalshi&apos;s result at once and
          reconcile the cash when it arrives. Every win and loss is on{" "}
          <Link href="/trades" className="underline underline-offset-2">
            Trades
          </Link>
          .
        </p>
      </section>

      <section>
        <h2 className="mb-3 text-base font-semibold">The forecast ledger</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          Every probability the bot acts on, from a model or the agent, is stored with the market&apos;s price at that moment. When the market resolves, both get a Brier score,
          and{" "}
          <Link href="/analytics" className="underline underline-offset-2">
            Analytics
          </Link>{" "}
          shows each source against the market and its calibration curve. A model whose last {c.skill_window} resolved forecasts score worse than the market stops opening
          positions until it scores better again{c.skill_gate ? "" : " (the gate is switched off now)"}; the agent sees its own record whenever it wakes. Nightly, the engine also
          measures how well Kalshi&apos;s own prices predicted its settled markets: well, it turns out, which is why every edge has to come from information, not from the
          prices alone.
        </p>
      </section>

      <section>
        <h2 className="mb-3 text-base font-semibold">How it runs</h2>
        <p className="text-muted-foreground text-sm leading-relaxed">
          A trading engine runs around the clock in Docker on a dedicated server. It holds the only Alpaca keys, reads Kalshi&apos;s public market data and the models&apos;
          inputs (ESPN, The Odds API, Open-Meteo, the National Weather Service, Kraken, Yahoo), runs its own news engine, wakes the agent on the AI model running on the same
          server&apos;s graphics cards, places orders, and writes everything to MongoDB. This website reads MongoDB and opens a WebSocket to the engine for the live feed. It
          never trades; the owner&apos;s controls (pause, kill switch, settings, selling a position) go to the engine as signed, audited commands. Paper trading only: no real
          money is ever at risk.
        </p>
      </section>

      <section>
        <h2 className="mb-3 text-base font-semibold">Sister projects</h2>
        <ul className="text-muted-foreground list-disc space-y-2 pl-5 text-sm leading-relaxed">
          <li>
            <a href="https://cryptomarketbot.app" className="text-foreground underline underline-offset-2">
              CryptoMarketBot
            </a>{" "}
            runs the same idea on crypto, trading a Kraken paper wallet 24/7.
          </li>
          <li>
            <a href="https://stockmarketbot.app" className="text-foreground underline underline-offset-2">
              StockMarketBot
            </a>{" "}
            runs it on US stocks and defined-risk options with a $10,000 Alpaca paper account.
          </li>
        </ul>
      </section>
    </div>
  )
}
