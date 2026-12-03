import type { ForecastDoc, OrderDoc } from "@mb/prediction-core/db"
import { MODEL_LABEL, type ModelName } from "@mb/prediction-core/markets"
import { ZapIcon } from "lucide-react"
import Link from "next/link"
import { Fragment } from "react"
import { Badge } from "@mb/ui/components/badge"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@mb/ui/components/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@mb/ui/components/tooltip"
import { brierScore, clock, closeTime, compact, contracts, dayClock, decisionHref, edge, points, price, prob, timeLeft, titleCase, usd } from "@/lib/format"
import type { ClosedTrade, DecisionRow, LivePosition, MarketRow, TradeRow } from "@/lib/queries"
import { cn } from "@/lib/utils"
import { ActionBadge, CategoryBadge, Delta, Empty, MarketLink, OutcomeBadge, StatusBadge } from "./bits"
import { CommandButton } from "./command"

function Scroll({ children }: { children: React.ReactNode }) {
  return <div className="overflow-x-auto rounded-xl border">{children}</div>
}

/** Who decided: the core's model by name, the agent, the owner, or code. */
export const deciderLabel = (decider: string | null | undefined, model?: string | null) =>
  decider === "core" ? (model ? (MODEL_LABEL[model as ModelName] ?? model) : "Edge core") : decider === "agent" ? "The agent" : decider === "owner" ? "Owner" : decider === "rules" ? "Rules" : "—"

/** A line across a scrolling table that stays in view on a phone (the table scrolls under it). */
const PINNED = "sticky left-2 max-w-[calc(100vw-3.5rem)] sm:static sm:max-w-none"

/**
 * Open positions, one row per market and side, each with its thesis on a line of its own under it.
 * `grouped`: the rows go under a heading row per event. `owner`: adds the owner's Sell button.
 */
export function PositionsTable({ positions, owner = false, grouped = false }: { positions: LivePosition[]; owner?: boolean; grouped?: boolean }) {
  if (positions.length === 0) return <Empty>No open positions.</Empty>
  const columns = owner ? 11 : 10
  const rows = grouped ? [...positions].sort((a, b) => a.event_ticker.localeCompare(b.event_ticker) || a.symbol.localeCompare(b.symbol)) : positions
  return (
    <Scroll>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="min-w-48">Market</TableHead>
            <TableHead>Side</TableHead>
            <TableHead className="text-right">Contracts</TableHead>
            <TableHead className="text-right">Avg price</TableHead>
            <TableHead className="text-right">Cost</TableHead>
            <TableHead className="text-right">Mark</TableHead>
            <TableHead className="text-right">Unrealized</TableHead>
            <TableHead className="text-right">Pays if right</TableHead>
            <TableHead className="text-right">Its probability</TableHead>
            <TableHead>Closes</TableHead>
            {owner && <TableHead />}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((p, i) => {
            const probability = p.plan?.probability ?? p.probability
            const thesis = p.plan?.thesis || p.thesis
            const exits = p.plan && (p.plan.take_profit !== null || p.plan.stop !== null) ? `Sells at ${price(p.plan.take_profit)} (take profit) or ${price(p.plan.stop)} (stop).` : null
            const heading = grouped && (i === 0 || rows[i - 1].event_ticker !== p.event_ticker)
            return (
              <Fragment key={`${p.symbol}:${p.outcome}`}>
                {heading && (
                  <TableRow className="bg-muted/40 hover:bg-muted/40">
                    <TableCell colSpan={columns} className="py-1.5 text-xs font-medium whitespace-normal">
                      <div className={PINNED}>
                        {p.event_title || p.title}
                        <span className="text-muted-foreground ml-2 font-mono font-normal">{p.event_ticker}</span>
                      </div>
                    </TableCell>
                  </TableRow>
                )}
                <TableRow className="border-b-0 align-top">
                  <TableCell className="whitespace-normal">
                    <MarketLink symbol={p.symbol} title={grouped ? p.sub || p.title : p.title} sub={grouped ? null : p.sub} />
                  </TableCell>
                  <TableCell>
                    <OutcomeBadge outcome={p.outcome} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{contracts(p.qty)}</TableCell>
                  <TableCell className="text-right tabular-nums">{price(p.avg_price)}</TableCell>
                  <TableCell className="text-right tabular-nums">{usd(p.cost_usd)}</TableCell>
                  <TableCell className="text-right tabular-nums">{price(p.mark)}</TableCell>
                  <TableCell className="text-right">
                    {p.unrealized_usd === null ? <span className="text-muted-foreground">—</span> : <Delta value={p.unrealized_usd} percent={p.cost_usd ? (p.unrealized_usd / p.cost_usd) * 100 : null} />}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{usd(p.payout_usd)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {prob(probability)}
                    {probability !== null && p.mark !== null && <p className="text-muted-foreground text-xs">market {prob(p.mark)}</p>}
                  </TableCell>
                  <TableCell className="text-muted-foreground text-xs whitespace-nowrap">
                    {p.close_time ? (
                      <>
                        <p className="text-foreground">{timeLeft(p.close_time)}</p>
                        <p>{closeTime(p.close_time)}</p>
                      </>
                    ) : (
                      "—"
                    )}
                  </TableCell>
                  {owner && (
                    <TableCell className="text-right">
                      <CommandButton
                        command={{ type: "position.close", symbol: p.symbol, outcome: p.outcome }}
                        label="Sell"
                        size="xs"
                        confirm={{
                          title: `Sell ${contracts(p.qty)} ${p.outcome === "yes" ? "Yes" : "No"} on ${p.symbol}?`,
                          description: `A limit at the bid${p.mark !== null ? ` (about ${price(p.mark)})` : ""}, immediate or cancel: whatever doesn't fill at once stays held.`,
                          action: "Sell",
                        }}
                      />
                    </TableCell>
                  )}
                </TableRow>
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={columns} className="text-muted-foreground pt-0 pb-3 text-xs whitespace-normal">
                    <div className={PINNED}>
                      <span className="text-foreground font-medium">{p.book === "agent" ? "The agent" : p.book === "core" ? deciderLabel("core", p.plan?.model) : "Thesis"}:</span>{" "}
                      {thesis || "No thesis recorded."}
                      {exits && <span className="ml-1 tabular-nums">{exits}</span>}
                    </div>
                  </TableCell>
                </TableRow>
              </Fragment>
            )
          })}
        </TableBody>
      </Table>
    </Scroll>
  )
}

/** What started the decision: the news items that woke the agent. */
function TriggeredBy({ d }: { d: DecisionRow }) {
  if (!d.triggered_by?.length) return null
  return (
    <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">
      <ZapIcon className="mr-1 inline size-3 align-[-2px]" aria-hidden />
      Triggered by our news engine:{" "}
      {d.triggered_by.map((i, n) => (
        <span key={i.id}>
          {n > 0 && " · "}
          {i.url ? (
            <a href={i.url} target="_blank" rel="noopener noreferrer nofollow" className="underline underline-offset-2">
              {i.title}
            </a>
          ) : (
            i.title
          )}
        </span>
      ))}
    </p>
  )
}

const decisionDetail = (d: DecisionRow) => {
  const parts: string[] = []
  if (d.qty) parts.push(`${contracts(d.qty)} × ${price(d.price)}${d.notional ? ` (${usd(d.notional)})` : ""}`)
  if (d.probability !== null) parts.push(`its ${prob(d.probability)} vs market ${prob(d.market_price)}`)
  if (d.edge !== null) parts.push(`edge ${edge(d.edge)}`)
  return parts.join(" · ") || null
}

export function DecisionsTable({ decisions, showDay = false, showMarket = true }: { decisions: DecisionRow[]; showDay?: boolean; showMarket?: boolean }) {
  if (decisions.length === 0) return <Empty>No decisions yet.</Empty>
  return (
    <Scroll>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Time</TableHead>
            {showMarket && <TableHead className="min-w-48">Market</TableHead>}
            <TableHead>Action</TableHead>
            <TableHead>Decider</TableHead>
            <TableHead className="text-right">Conv.</TableHead>
            <TableHead className="min-w-72">Rationale</TableHead>
            <TableHead>Result</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {decisions.map((d) => {
            const extra = decisionDetail(d)
            const failedCheck = d.checks?.find((c) => !c.ok)
            const when = showDay ? dayClock(d.created_at) : clock(d.created_at)
            return (
              <TableRow key={d._id} className="align-top">
                <TableCell className="text-muted-foreground whitespace-nowrap">
                  {decisionHref(d) ? (
                    <Link href={decisionHref(d)!} className="hover:underline">
                      {when}
                    </Link>
                  ) : (
                    when
                  )}
                </TableCell>
                {showMarket && (
                  <TableCell className="whitespace-normal">
                    <MarketLink symbol={d.symbol} title={d.title} />
                  </TableCell>
                )}
                <TableCell>
                  <span className="flex items-center gap-1">
                    <ActionBadge action={d.action} />
                    {d.outcome && <OutcomeBadge outcome={d.outcome} />}
                  </span>
                </TableCell>
                <TableCell className="text-muted-foreground text-sm whitespace-nowrap">{deciderLabel(d.decider, d.model)}</TableCell>
                <TableCell className="text-right tabular-nums">{d.conviction !== null ? `${d.conviction}/10` : "—"}</TableCell>
                <TableCell className="text-sm whitespace-normal">
                  <p>{d.rationale}</p>
                  {extra && <p className="text-muted-foreground mt-1 text-xs tabular-nums">{extra}</p>}
                  <TriggeredBy d={d} />
                </TableCell>
                <TableCell className="whitespace-normal">
                  <div className="flex flex-col items-start gap-1">
                    {d.checks?.length ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="cursor-help">
                            <StatusBadge status={d.status} />
                          </span>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-sm">
                          <ul className="space-y-0.5 text-xs">
                            {d.checks.map((c, i) => (
                              <li key={i}>
                                {c.ok ? "✓" : "✗"} {c.name}: {c.detail}
                              </li>
                            ))}
                          </ul>
                        </TooltipContent>
                      </Tooltip>
                    ) : (
                      <StatusBadge status={d.status} />
                    )}
                    {(d.reason ?? failedCheck?.detail) && <span className="text-muted-foreground max-w-56 text-xs">{d.reason ?? failedCheck?.detail}</span>}
                  </div>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </Scroll>
  )
}

const ROLE_LABEL: Record<TradeRow["role"], string> = { entry: "Entry", exit: "Exit", settlement: "Settlement" }

/** Every fill: what was bought or sold, at what price, and what a sale realized. */
export function TradesTable({ trades, showDay = true, showMarket = true }: { trades: TradeRow[]; showDay?: boolean; showMarket?: boolean }) {
  if (trades.length === 0) return <Empty>No fills yet.</Empty>
  return (
    <Scroll>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Filled</TableHead>
            {showMarket && <TableHead className="min-w-56">Market</TableHead>}
            <TableHead>Side</TableHead>
            <TableHead>Type</TableHead>
            <TableHead className="text-right">Contracts</TableHead>
            <TableHead className="text-right">Price</TableHead>
            <TableHead className="text-right">Value</TableHead>
            <TableHead className="text-right">Realized P&L</TableHead>
            <TableHead>Decider</TableHead>
            <TableHead className="min-w-64">Why</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {trades.map((t) => (
            <TableRow key={t.id} className="align-top">
              <TableCell className="text-muted-foreground whitespace-nowrap">{showDay ? dayClock(t.at) : clock(t.at)}</TableCell>
              {showMarket && (
                <TableCell className="whitespace-normal">
                  <MarketLink symbol={t.symbol} title={t.title} sub={t.sub} />
                </TableCell>
              )}
              <TableCell>
                <span className="flex items-center gap-1">
                  <ActionBadge action={t.side} />
                  <OutcomeBadge outcome={t.outcome} />
                </span>
              </TableCell>
              <TableCell className="text-muted-foreground">{ROLE_LABEL[t.role] ?? titleCase(t.role)}</TableCell>
              <TableCell className="text-right tabular-nums">{contracts(t.qty)}</TableCell>
              <TableCell className="text-right tabular-nums">{price(t.price)}</TableCell>
              <TableCell className="text-right tabular-nums">{usd(t.qty * t.price)}</TableCell>
              <TableCell className="text-right">{t.realized_pnl === null ? <span className="text-muted-foreground">—</span> : <Delta value={t.realized_pnl} />}</TableCell>
              <TableCell className="text-muted-foreground text-sm whitespace-nowrap">{deciderLabel(t.decider)}</TableCell>
              <TableCell className="text-muted-foreground text-xs whitespace-normal">
                {t.probability !== null && <p className="text-foreground tabular-nums">Its probability: {prob(t.probability)}</p>}
                {decisionHref(t) ? (
                  <Link href={decisionHref(t)!} className="hover:text-foreground line-clamp-3 hover:underline">
                    {t.rationale}
                  </Link>
                ) : (
                  <p className="line-clamp-3">{t.rationale ?? "—"}</p>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Scroll>
  )
}

/** How a position ended: sold, or the market's result for the side held. */
export function ClosedBadge({ c }: { c: Pick<ClosedTrade, "how" | "result" | "won"> }) {
  if (c.how === "sale") return <StatusBadge status="closed" label="Sold" />
  if (c.result === "void") return <StatusBadge status="void" label="Void" />
  return <StatusBadge status={c.won ? "won" : "lost"} label={c.won ? "Won" : "Lost"} />
}

/** Positions closed by a sale or a settlement, newest first. */
export function ClosedTable({ closed, showDay = true, showMarket = true }: { closed: ClosedTrade[]; showDay?: boolean; showMarket?: boolean }) {
  if (closed.length === 0) return <Empty>No closed positions yet.</Empty>
  return (
    <Scroll>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Closed</TableHead>
            {showMarket && <TableHead className="min-w-56">Market</TableHead>}
            <TableHead>Side</TableHead>
            <TableHead>How</TableHead>
            <TableHead className="text-right">Contracts</TableHead>
            <TableHead className="text-right">Avg paid</TableHead>
            <TableHead className="text-right">Exit</TableHead>
            <TableHead className="text-right">P&L</TableHead>
            <TableHead>Decider</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {closed.map((c) => (
            <TableRow key={`${c.how}:${c.id}`} className="align-top">
              <TableCell className="text-muted-foreground whitespace-nowrap">{showDay ? dayClock(c.closed_at) : clock(c.closed_at)}</TableCell>
              {showMarket && (
                <TableCell className="whitespace-normal">
                  <MarketLink symbol={c.symbol} title={c.title} sub={c.sub} />
                </TableCell>
              )}
              <TableCell>
                <OutcomeBadge outcome={c.outcome} />
              </TableCell>
              <TableCell>
                <ClosedBadge c={c} />
              </TableCell>
              <TableCell className="text-right tabular-nums">{contracts(c.qty)}</TableCell>
              <TableCell className="text-right tabular-nums">{price(c.entry_price)}</TableCell>
              <TableCell className="text-right tabular-nums">{price(c.exit_price)}</TableCell>
              <TableCell className="text-right">
                <Delta value={c.pnl_usd} percent={c.return_pct} />
              </TableCell>
              <TableCell className="text-muted-foreground text-sm whitespace-nowrap">{deciderLabel(c.book, c.model)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Scroll>
  )
}

/** Every order on one market, filled or not, with Alpaca's reason for a rejection. */
export function OrdersTable({ orders }: { orders: OrderDoc[] }) {
  if (orders.length === 0) return <Empty>No orders on this market.</Empty>
  return (
    <Scroll>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Sent</TableHead>
            <TableHead>Side</TableHead>
            <TableHead>Type</TableHead>
            <TableHead className="text-right">Contracts</TableHead>
            <TableHead className="text-right">Limit</TableHead>
            <TableHead className="text-right">Filled</TableHead>
            <TableHead className="text-right">Avg fill</TableHead>
            <TableHead>Time in force</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {orders.map((o) => (
            <TableRow key={o._id} className="align-top">
              <TableCell className="text-muted-foreground whitespace-nowrap">{dayClock(o.submitted_at ?? o.created_at)}</TableCell>
              <TableCell>
                <span className="flex items-center gap-1">
                  <ActionBadge action={o.side} />
                  <OutcomeBadge outcome={o.outcome} />
                </span>
              </TableCell>
              <TableCell className="text-muted-foreground">{ROLE_LABEL[o.role] ?? titleCase(o.role)}</TableCell>
              <TableCell className="text-right tabular-nums">{contracts(o.qty)}</TableCell>
              <TableCell className="text-right tabular-nums">{price(o.limit_price)}</TableCell>
              <TableCell className="text-right tabular-nums">{contracts(o.filled_qty)}</TableCell>
              <TableCell className="text-right tabular-nums">{price(o.filled_avg_price)}</TableCell>
              <TableCell className="text-muted-foreground font-mono text-xs uppercase">{o.time_in_force}</TableCell>
              <TableCell className="whitespace-normal">
                <StatusBadge status={o.status} />
                {o.reject_reason && <p className="text-muted-foreground mt-1 max-w-64 text-xs">{o.reject_reason}</p>}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Scroll>
  )
}

/** The probabilities the bot acted on for one market, and how each scored once it resolved. */
export function ForecastsTable({ forecasts }: { forecasts: ForecastDoc[] }) {
  if (forecasts.length === 0) return <Empty>No forecasts on this market yet.</Empty>
  return (
    <Scroll>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Made</TableHead>
            <TableHead>Source</TableHead>
            <TableHead className="text-right">Its P(Yes)</TableHead>
            <TableHead className="text-right">Market P(Yes)</TableHead>
            <TableHead>Result</TableHead>
            <TableHead className="text-right">Its Brier</TableHead>
            <TableHead className="text-right">Market&apos;s Brier</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {forecasts.map((f) => {
            const better = f.brier !== null && f.market_brier !== null ? f.brier < f.market_brier : null
            return (
              <TableRow key={f._id}>
                <TableCell className="text-muted-foreground whitespace-nowrap">{dayClock(f.created_at)}</TableCell>
                <TableCell className="text-sm">{MODEL_LABEL[f.source] ?? f.source}</TableCell>
                <TableCell className="text-right tabular-nums">{prob(f.p_yes)}</TableCell>
                <TableCell className="text-right tabular-nums">{prob(f.market_p_yes)}</TableCell>
                <TableCell>{f.result ? <StatusBadge status={f.result === "void" ? "void" : "settled"} label={f.result === "void" ? "Void" : `Resolved ${f.result === "yes" ? "Yes" : "No"}`} /> : <span className="text-muted-foreground text-xs">open</span>}</TableCell>
                <TableCell className={cn("text-right tabular-nums", better === true && "text-gain", better === false && "text-loss")}>{brierScore(f.brier)}</TableCell>
                <TableCell className="text-muted-foreground text-right tabular-nums">{brierScore(f.market_brier)}</TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </Scroll>
  )
}

/** The Yes side's bid and ask in cents: "46¢ / 48¢". */
export const quoteText = (m: Pick<MarketRow, "yes_bid" | "yes_ask">) => `${price(m.yes_bid)} / ${price(m.yes_ask)}`

/** The universe's rows: the question, the Yes price, volume, the close, and the model's view where one covers it. */
export function MarketsTable({
  markets,
  held = new Map(),
  watched = new Map(),
  showCategory = true,
}: {
  markets: MarketRow[]
  held?: Map<string, { outcome: string; qty: number }>
  watched?: Map<string, string[]>
  showCategory?: boolean
}) {
  if (markets.length === 0) return <Empty>No markets match.</Empty>
  return (
    <Scroll>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="min-w-64">Market</TableHead>
            <TableHead className="text-right">Yes bid / ask</TableHead>
            <TableHead className="text-right">Since yesterday</TableHead>
            <TableHead className="text-right">24 h volume</TableHead>
            <TableHead>Closes</TableHead>
            <TableHead className="text-right">Fair value</TableHead>
            <TableHead className="text-right">Edge</TableHead>
            <TableHead>Bot</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {markets.map((m) => {
            const mid = m.yes_bid !== null && m.yes_ask !== null ? (m.yes_bid + m.yes_ask) / 2 : m.last
            const move = !m.result && mid !== null && m.previous !== null ? mid - m.previous : null
            const h = held.get(m._id)
            const w = watched.get(m._id)
            return (
              <TableRow key={m._id} className="align-top">
                <TableCell className="whitespace-normal">
                  <MarketLink symbol={m._id} title={m.title} sub={m.yes_sub_title} />
                  {showCategory && (
                    <span className="mt-1 flex flex-wrap gap-1">
                      <CategoryBadge category={m.category} />
                    </span>
                  )}
                </TableCell>
                <TableCell className="text-right font-mono text-sm whitespace-nowrap tabular-nums">{quoteText(m)}</TableCell>
                <TableCell className={cn("text-right text-xs whitespace-nowrap tabular-nums", move === null || Math.abs(move) < 0.005 ? "text-muted-foreground" : move > 0 ? "text-gain" : "text-loss")}>
                  {points(move)}
                </TableCell>
                <TableCell className="text-right tabular-nums">{compact(m.volume_24h)}</TableCell>
                <TableCell className="text-muted-foreground text-xs whitespace-nowrap">
                  <p className="text-foreground">{m.result ? `Settled ${m.result.value}` : timeLeft(m.close_time)}</p>
                  <p>{closeTime(m.close_time)}</p>
                </TableCell>
                <TableCell className="text-right text-sm whitespace-nowrap tabular-nums">
                  {m.fair ? (
                    <>
                      {prob(m.fair.p_yes)}
                      <p className="text-muted-foreground text-xs">{MODEL_LABEL[m.fair.model] ?? m.fair.model}</p>
                    </>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-right text-sm whitespace-nowrap tabular-nums">
                  {m.edge ? (
                    <>
                      <span className={m.edge.edge > 0 ? "text-gain" : "text-muted-foreground"}>{edge(m.edge.edge)}</span>
                      <p className="text-muted-foreground text-xs">
                        buy {m.edge.outcome === "yes" ? "Yes" : "No"} at {price(m.edge.price)}
                      </p>
                    </>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell>
                  <div className="flex flex-col items-start gap-1">
                    {h && (
                      <Badge variant="secondary" className="whitespace-nowrap">
                        Holds {contracts(h.qty)} {h.outcome === "yes" ? "Yes" : "No"}
                      </Badge>
                    )}
                    {w && (
                      <Badge variant="outline" title={w.join("; ")}>
                        Watched
                      </Badge>
                    )}
                    {!m.tradable && !m.result && <span className="text-muted-foreground text-xs">tracked only</span>}
                  </div>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </Scroll>
  )
}

export function DayRows({
  days,
}: {
  days: {
    day: string
    stats: { pnl: number; pnl_pct: number; end_equity: number; orders_filled: number; settled: number; won: number; lost: number } | null
    decisions: { total: number; executed: number }
  }[]
}) {
  if (days.length === 0) return <Empty>No days recorded yet.</Empty>
  return (
    <Scroll>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Day (New York)</TableHead>
            <TableHead className="text-right">P&L</TableHead>
            <TableHead className="text-right">End equity</TableHead>
            <TableHead className="text-right">Fills</TableHead>
            <TableHead className="text-right">Settled: won / lost</TableHead>
            <TableHead className="text-right">Decisions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {days.map(({ day, stats, decisions }) => (
            <TableRow key={day}>
              <TableCell>
                <Link href={`/journal/${day}`} className="font-medium hover:underline">
                  {new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })}
                </Link>
              </TableCell>
              <TableCell className="text-right">{stats ? <Delta value={stats.pnl} percent={stats.pnl_pct} /> : <span className="text-muted-foreground">in progress</span>}</TableCell>
              <TableCell className="text-right tabular-nums">{stats ? usd(stats.end_equity) : "—"}</TableCell>
              <TableCell className="text-right tabular-nums">{stats?.orders_filled ?? "—"}</TableCell>
              <TableCell className="text-right tabular-nums">{stats ? `${stats.won} / ${stats.lost}` : "—"}</TableCell>
              <TableCell className="text-right tabular-nums">
                {decisions.executed}/{decisions.total}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Scroll>
  )
}
