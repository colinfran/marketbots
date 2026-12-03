import { MARKET_TICKER_PATTERN, MODEL_LABEL, sellPrice, buyPrice, spreadOf, yesMid } from "@mb/prediction-core/markets"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { cache } from "react"
import { LivePrice } from "@mb/ui/live"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@mb/ui/components/card"
import { CategoryBadge, Delta, Empty, KV, OutcomeBadge, SectionTitle, Stat, StatusBadge } from "@/components/bits"
import { PriceChart, type PriceLevel } from "@/components/charts"
import { ClosedTable, DecisionsTable, ForecastsTable, MarketsTable, OrdersTable, TradesTable } from "@/components/tables"
import { ago, closeTime, compact, contracts, dayClock, edge, price, prob, timeLeft, titleCase, usd } from "@/lib/format"
import { getMarketPage } from "@/lib/queries"
import { clip, pageMetadata } from "@/lib/site"

type Props = { params: Promise<{ ticker: string }> }

const tickerOf = async (params: Props["params"]) => decodeURIComponent((await params).ticker).toUpperCase()

/** One fetch per request, shared by the metadata and the page. */
const load = cache((ticker: string) => getMarketPage(ticker))

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const ticker = await tickerOf(params)
  if (!MARKET_TICKER_PATTERN.test(ticker)) return { title: "Market not found", robots: { index: false } }
  const page = await load(ticker).catch(() => null)
  const title = page?.market ? `${page.market.title}${page.market.yes_sub_title ? `: ${page.market.yes_sub_title}` : ""}` : ticker
  return pageMetadata({
    title: clip(`${title} · prediction market`, 70),
    description: clip(`${title} (${ticker}) on Kalshi: the Yes price over time, the rules, the bot's fair value, forecasts, decisions and trades on this market.`, 160),
    path: `/markets/${encodeURIComponent(ticker)}`,
  })
}

export default async function MarketPage({ params }: Props) {
  const ticker = await tickerOf(params)
  if (!MARKET_TICKER_PATTERN.test(ticker)) notFound()
  const { market: m, held, plans, forecasts, decisions, orders, trades, closed, charts, siblings } = await load(ticker)
  if (!m && !decisions.length && !orders.length && !closed.length) notFound()

  const title = m?.title ?? decisions[0]?.title ?? closed[0]?.title ?? ticker
  const mid = m ? yesMid(m) : null
  const realized = closed.reduce((s, c) => s + c.pnl_usd, 0)
  const position = held[0] ?? null
  const plan = position ? (plans.find((p) => p.outcome === position.outcome) ?? null) : null

  const levels: PriceLevel[] = []
  if (m?.fair) levels.push({ label: "Fair", value: m.fair.p_yes })
  if (position) levels.push({ label: "Avg entry", value: position.outcome === "yes" ? position.avg_price : 1 - position.avg_price })

  return (
    <div className="space-y-8">
      <div>
        <Link href="/markets" className="text-muted-foreground text-sm hover:underline">
          ← Markets
        </Link>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight">{title}</h1>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          {m?.yes_sub_title && <span>Yes = {m.yes_sub_title}</span>}
          <span className="text-muted-foreground font-mono text-xs">{ticker}</span>
          {m && <CategoryBadge category={m.category} />}
          {m?.result ? (
            <StatusBadge status="settled" label={`Settled ${m.result.value === "void" ? "void" : m.result.value === "yes" ? "Yes" : "No"}`} />
          ) : m ? (
            <StatusBadge status={m.tradable ? "tradable" : "tracked"} label={m.tradable ? "Tradable" : `Tracked only${m.reason ? `: ${m.reason}` : ""}`} />
          ) : (
            <span className="text-muted-foreground text-xs">no longer in the universe</span>
          )}
          {m && (
            <span className="text-muted-foreground">
              Yes <LivePrice symbol={ticker} initial={mid} className="text-foreground font-mono" />
            </span>
          )}
        </div>
        {m?.event_title && <p className="text-muted-foreground mt-1 text-sm">Event: {m.event_title}</p>}
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Yes bid / ask"
          value={m ? `${price(m.yes_bid)} / ${price(m.yes_ask)}` : "—"}
          sub={m && <span className="text-muted-foreground">No costs {price(buyPrice(m, "no"))} · spread {price(spreadOf(m))}</span>}
        />
        <Stat
          label="Fair value"
          value={m?.fair ? prob(m.fair.p_yes) : "—"}
          sub={
            <span className="text-muted-foreground">
              {m?.fair
                ? `${MODEL_LABEL[m.fair.model] ?? m.fair.model} · confidence ${prob(m.fair.confidence)}${m.edge ? ` · ${m.edge.outcome === "yes" ? "Yes" : "No"} edge ${edge(m.edge.edge)}` : ""}`
                : "No model covers this market"}
            </span>
          }
        />
        <Stat
          label="Position"
          value={position ? `${contracts(position.qty)} ${position.outcome === "yes" ? "Yes" : "No"}` : "None"}
          sub={
            position ? (
              <span className="text-muted-foreground">
                avg {price(position.avg_price)} · mark {price(position.mark)} · <Delta value={position.unrealized_usd} />
              </span>
            ) : (
              <span className="text-muted-foreground">Realized here: {usd(realized, { sign: true })}</span>
            )
          }
        />
        <Stat
          label="Closes"
          value={<span className="text-lg">{m ? timeLeft(m.close_time) : "—"}</span>}
          sub={<span className="text-muted-foreground">{m ? `${closeTime(m.close_time)} · ${compact(m.volume_24h)} traded in 24 h` : "—"}</span>}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">The Yes price & the bot&apos;s trades</CardTitle>
          <CardDescription>
            The Yes price is the market&apos;s probability. Markers sit at the Yes price of each fill (a No contract at 54¢ is Yes at 46¢): ▲ a bet on Yes (a Yes buy or a No
            sale), ▼ a bet on No. The dashed lines are the model&apos;s fair value and the position&apos;s average entry.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <PriceChart title={title} ranges={charts} levels={levels} />
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Latest quote</CardTitle>
            <CardDescription>{m?.quote_at ? `Kalshi's book, ${ago(m.quote_at)}` : "No quote yet."}</CardDescription>
          </CardHeader>
          {m && (
            <CardContent>
              <KV label="Yes bid">
                {price(m.yes_bid)}
                {m.yes_bid_size !== null ? ` × ${contracts(m.yes_bid_size)}` : ""}
              </KV>
              <KV label="Yes ask">
                {price(m.yes_ask)}
                {m.yes_ask_size !== null ? ` × ${contracts(m.yes_ask_size)}` : ""}
              </KV>
              <KV label="No bid / ask">
                {price(sellPrice(m, "no"))} / {price(buyPrice(m, "no"))}
              </KV>
              <KV label="Last trade">{price(m.last)}</KV>
              <KV label="Yesterday">{price(m.previous)}</KV>
              <KV label="Open interest">{contracts(m.open_interest)}</KV>
              <KV label="Opened">{m.open_time ? dayClock(m.open_time) : "—"}</KV>
              <KV label="Outcome known">{m.occurs_at ? closeTime(m.occurs_at) : "—"}</KV>
              <KV label="Can close early">{m.can_close_early ? "yes" : "no"}</KV>
            </CardContent>
          )}
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Fair value</CardTitle>
            <CardDescription>
              {m?.fair
                ? `${MODEL_LABEL[m.fair.model] ?? m.fair.model}, ${ago(m.fair.at)}: P(Yes) ${prob(m.fair.p_yes)} at ${prob(m.fair.confidence)} confidence. Its inputs:`
                : "None of the bot's models (sportsbook consensus, weather ensemble, volatility model) covers this market. The agent may still trade it on its own probability."}
            </CardDescription>
          </CardHeader>
          {m?.fair && (
            <CardContent>
              {Object.entries(m.fair.inputs).map(([k, v]) => (
                <KV key={k} label={titleCase(k)}>
                  {v ?? "—"}
                </KV>
              ))}
              {m.edge && (
                <KV label="Best edge after fees">
                  {m.edge.outcome === "yes" ? "Yes" : "No"} at {price(m.edge.price)}: {edge(m.edge.edge)}
                </KV>
              )}
            </CardContent>
          )}
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">The bot&apos;s plan</CardTitle>
            <CardDescription>{plan ? `Opened ${dayClock(plan.opened_at)} by ${plan.book === "core" ? `the edge core (${MODEL_LABEL[plan.model ?? "agent"]})` : "the agent"}.` : "No open position on this market."}</CardDescription>
          </CardHeader>
          {plan && position && (
            <CardContent className="space-y-2 text-sm">
              <p className="flex flex-wrap items-center gap-2">
                <OutcomeBadge outcome={plan.outcome} /> {contracts(position.qty)} contracts · pays {usd(position.payout_usd)} if right
              </p>
              <KV label="Its probability">
                {prob(plan.probability)} (at entry {prob(plan.entry_probability)})
              </KV>
              <KV label="Entry">{price(plan.entry_price)}</KV>
              <KV label="Take profit / stop">
                {price(plan.take_profit)} / {price(plan.stop)}
              </KV>
              <p className="text-muted-foreground">{plan.thesis || "No thesis recorded."}</p>
            </CardContent>
          )}
        </Card>
      </div>

      {m?.rules && (
        <section>
          <SectionTitle>Rules</SectionTitle>
          <p className="text-muted-foreground max-w-4xl text-sm leading-relaxed whitespace-pre-wrap">{m.rules}</p>
        </section>
      )}

      <section>
        <SectionTitle>Forecasts</SectionTitle>
        <p className="text-muted-foreground mb-3 max-w-3xl text-xs">Every probability the bot acted on here, with the market&apos;s price at that moment, scored once the market resolves (lower Brier is better).</p>
        <ForecastsTable forecasts={forecasts} />
      </section>
      <section>
        <SectionTitle>Decisions</SectionTitle>
        <DecisionsTable decisions={decisions} showDay showMarket={false} />
      </section>
      <section>
        <SectionTitle>Orders</SectionTitle>
        <OrdersTable orders={orders} />
      </section>
      {trades.length > 0 && (
        <section>
          <SectionTitle>Fills</SectionTitle>
          <TradesTable trades={trades} showMarket={false} />
        </section>
      )}
      {closed.length > 0 && (
        <section>
          <SectionTitle>Closed positions</SectionTitle>
          <ClosedTable closed={closed} showMarket={false} />
        </section>
      )}
      {siblings.length > 0 ? (
        <section>
          <SectionTitle>Other markets of this event</SectionTitle>
          <MarketsTable markets={siblings} showCategory={false} />
        </section>
      ) : (
        !m && <Empty>This market left the universe a week after it settled; the bot&apos;s records on it are above.</Empty>
      )}
    </div>
  )
}
