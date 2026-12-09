import { CATEGORY_LABEL, type Category, MODEL_LABEL, type ModelName } from "@mb/prediction-core/markets"
import { CALIBRATION_HORIZONS_H } from "@mb/prediction-core/models"
import type { Metadata } from "next"
import Link from "next/link"
import { NewsFunnelCard } from "@mb/ui/analytics"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@mb/ui/components/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@mb/ui/components/table"
import { Delta, Empty, PageHeader, SectionTitle, Stat } from "@/components/bits"
import { CalibrationChart } from "@/components/calibration-chart"
import { CumulativePnlChart, DailyPnlChart, EquityChart } from "@/components/charts"
import { brierScore, dayClock, edge, num, pct, prob, usd } from "@/lib/format"
import { getBooks, getEquitySeries, getLedger, getLiveAccount, getSettings, getWireAnalytics, listDailyStats } from "@/lib/queries"
import { calibration, cumulativePnl, groupPnl, type LedgerRow, maxDrawdownPct, type PnlGroup, priceBuckets, scoreSources } from "@/lib/results"
import { pageMetadata } from "@/lib/site"
import { cn } from "@/lib/utils"

export const metadata: Metadata = pageMetadata({
  title: "Performance analytics and the forecast ledger",
  description:
    "PredictionMarketBot's paper results: the equity curve, daily P&L, P&L by category and by decider, and the forecast ledger: the Brier score of every probability it acted on against the market's price, and its calibration curve.",
  path: "/analytics",
})

const deciderKey = (c: { book: string | null; model: ModelName | null }) => (c.book === "core" ? `core:${c.model ?? "core"}` : (c.book ?? "other"))
const deciderName = (key: string) =>
  key === "agent" ? "The agent" : key === "other" ? "Owner or rules" : key.startsWith("core:") ? `Edge core: ${MODEL_LABEL[key.slice(5) as ModelName] ?? "model not recorded"}` : key

function PnlTable({ rows, name, empty }: { rows: PnlGroup[]; name: (key: string) => string; empty: string }) {
  if (!rows.length) return <Empty>{empty}</Empty>
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="text-xs" />
          <TableHead className="text-right text-xs">Closed</TableHead>
          <TableHead className="text-right text-xs">Win rate</TableHead>
          <TableHead className="text-right text-xs">Contracts</TableHead>
          <TableHead className="text-right text-xs">Net P&L</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.key}>
            <TableCell className="text-sm">{name(r.key)}</TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums">{r.n}</TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums">{r.n ? `${Math.round((r.wins / r.n) * 100)}%` : "—"}</TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums">{num(r.contracts, 0)}</TableCell>
            <TableCell className="text-right text-xs">
              <Delta value={r.pnl} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** Skill in %: above zero, the bot's probabilities beat the prices it traded against. */
const skillText = (skill: number | null) => (skill === null ? "—" : pct(skill * 100, { digits: 1 }))

function LedgerTable({
  rows,
  all,
  window,
  minForecasts,
  scoringFirst,
}: {
  rows: LedgerRow[]
  all: LedgerRow | null
  window: number
  minForecasts: number
  /** Whether the core only records this row's forecasts for now, without trading them. */
  scoringFirst: (r: LedgerRow) => boolean
}) {
  const sourceName = (r: LedgerRow) =>
    r.source === "all" ? "All sources" : `${MODEL_LABEL[r.source as ModelName] ?? r.source}${r.split && r.category ? ` · ${CATEGORY_LABEL[r.category]}` : ""}`
  return (
    <div className="overflow-x-auto rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Source</TableHead>
            <TableHead className="text-right">Resolved</TableHead>
            <TableHead className="text-right">Its Brier</TableHead>
            <TableHead className="text-right">Market&apos;s Brier</TableHead>
            <TableHead className="text-right">Skill</TableHead>
            <TableHead className="text-right">Skill, last {window}</TableHead>
            <TableHead>Gate</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {[...rows, ...(all && rows.length > 1 ? [all] : [])].map((r) => {
            const gated = r.source !== "agent" && r.source !== "all" && r.recentN >= minForecasts && r.recentSkill !== null && r.recentSkill < 0
            return (
              <TableRow key={`${r.source}:${r.split ? r.category : ""}`} className={cn(r.source === "all" && "font-medium")}>
                <TableCell>{sourceName(r)}</TableCell>
                <TableCell className="text-right tabular-nums">{num(r.n, 0)}</TableCell>
                <TableCell className="text-right tabular-nums">{brierScore(r.brier)}</TableCell>
                <TableCell className="text-muted-foreground text-right tabular-nums">{brierScore(r.marketBrier)}</TableCell>
                <TableCell className={cn("text-right tabular-nums", (r.skill ?? 0) > 0 ? "text-gain" : (r.skill ?? 0) < 0 ? "text-loss" : "")}>{skillText(r.skill)}</TableCell>
                <TableCell className="text-right tabular-nums">{skillText(r.recentSkill)}</TableCell>
                <TableCell className="text-muted-foreground text-xs">
                  {r.source === "agent" || r.source === "all"
                    ? "—"
                    : gated
                      ? "stopped: worse than the market"
                      : scoringFirst(r)
                        ? "scoring first (off in Admin)"
                        : r.recentN < minForecasts
                          ? `needs ${minForecasts - r.recentN} more`
                          : "opens positions"}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}

export default async function AnalyticsPage({ searchParams }: { searchParams: Promise<{ cal?: string }> }) {
  const { cal } = await searchParams
  const [live, stats, series, books, settings, ledger, w] = await Promise.all([getLiveAccount(), listDailyStats(), getEquitySeries(), getBooks(), getSettings(), getLedger(), getWireAnalytics()])
  const start = settings.account.starting_capital
  const { closed } = books
  const grossWin = closed.reduce((s, c) => s + Math.max(0, c.pnl_usd), 0)
  const grossLoss = -closed.reduce((s, c) => s + Math.min(0, c.pnl_usd), 0)
  const settled = closed.filter((c) => c.how === "settlement" && c.won !== null)
  const won = settled.filter((c) => c.won).length
  const green = stats.filter((s) => s.pnl > 0).length
  const days = stats
    .slice(0, 120)
    .reverse()
    .map((s) => ({ day: s.trading_day, pnl: s.pnl, pnl_pct: s.pnl_pct }))
  const byCategory = groupPnl(closed, (c) => c.category)
  const byDecider = groupPnl(closed, deciderKey)
  const buckets = priceBuckets(closed)
  const scores = scoreSources(ledger.forecasts, settings.core.skill_window)
  const curve = calibration(ledger.forecasts)
  const table = ledger.table
  const tableCategories = table ? Object.keys(table.cells).sort((a, b) => (a === "all" ? -1 : b === "all" ? 1 : a.localeCompare(b))) : []
  const calCategory = tableCategories.find((c) => c === cal) ?? tableCategories[0]

  return (
    <div className="space-y-8">
      <PageHeader
        title="Analytics"
        description="Paper results, and whether the bot's probabilities are better than the market's. Small samples are noise: a model is only judged by its forecast ledger once enough of its markets have resolved."
      />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Total return" value={<Delta percent={live?.totalPnlPct ?? null} className="text-2xl" />} sub={<span className="text-muted-foreground">{usd(live?.totalPnl)} since the {usd(start, { whole: true })} start</span>} />
        <Stat
          label="Settlements won"
          value={settled.length ? `${won}/${settled.length}` : "—"}
          sub={<span className="text-muted-foreground">{stats.length ? `${green}/${stats.length} green days` : "No completed days yet"}</span>}
        />
        <Stat label="Max drawdown" value={stats.length ? pct(maxDrawdownPct(stats, start)) : "—"} sub={<span className="text-muted-foreground">from daily closing equity</span>} />
        <Stat
          label="Profit factor"
          value={grossLoss > 0 ? num(grossWin / grossLoss) : "—"}
          sub={
            <span className="text-muted-foreground">
              {usd(grossWin)} won / {usd(grossLoss)} lost
            </span>
          }
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Portfolio value</CardTitle>
            <CardDescription>Dashed line is the {usd(start, { whole: true })} starting balance.</CardDescription>
          </CardHeader>
          <CardContent>
            <EquityChart series={series} baseline={start} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Realized P&L over time</CardTitle>
            <CardDescription>Running total; each step is one position closed by a sale or a settlement. Hover for the market and amount.</CardDescription>
          </CardHeader>
          <CardContent>
            <CumulativePnlChart points={cumulativePnl(closed, (c) => (c.sub ? `${c.title}: ${c.sub}` : c.title))} />
          </CardContent>
        </Card>
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Daily P&L</CardTitle>
            <CardDescription>Each bar is one New York day. Bars above zero are green days.</CardDescription>
          </CardHeader>
          <CardContent>
            <DailyPnlChart days={days} />
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">P&L by category</CardTitle>
            <CardDescription>Closed positions (sales and settlements), after fees.</CardDescription>
          </CardHeader>
          <CardContent>
            <PnlTable rows={byCategory} name={(k) => CATEGORY_LABEL[k as Category] ?? k} empty="No closed positions yet." />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">P&L by decider</CardTitle>
            <CardDescription>Who opened the position: one of the edge core&apos;s three models, or the agent.</CardDescription>
          </CardHeader>
          <CardContent>
            <PnlTable rows={byDecider} name={deciderName} empty="No closed positions yet." />
          </CardContent>
        </Card>
      </div>

      <section className="space-y-4">
        <SectionTitle>The forecast ledger</SectionTitle>
        <p className="text-muted-foreground max-w-3xl text-sm">
          Every probability the bot acts on is stored with the market&apos;s price at that moment. When the market resolves, both get a Brier score (the squared gap between the
          probability of Yes and what happened: 0 is perfect, 0.25 is a coin flip). Skill is 1 − the bot&apos;s total over the market&apos;s: above zero, the bot priced these
          questions better than the market it traded against. A model whose last {settings.core.skill_window} resolved forecasts on a category score worse than the market stops
          opening positions there{settings.core.skill_gate ? "" : " (the gate is switched off now)"}, once it has {settings.core.skill_min_forecasts}.
        </p>
        {scores.rows.length === 0 ? (
          <Empty>No forecast has resolved yet.</Empty>
        ) : (
          <LedgerTable
            rows={scores.rows}
            all={scores.all}
            window={settings.core.skill_window}
            minForecasts={settings.core.skill_min_forecasts}
            scoringFirst={(r) =>
              !(settings.core.models as string[]).includes(r.source) || (r.source === "levels" && r.category === "financials" && !settings.models.levels.index_entries)
            }
          />
        )}
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Calibration</CardTitle>
              <CardDescription>
                For every ten-point bucket of stated probability, how often Yes happened ({num(curve.n, 0)} resolved forecasts). Points on the diagonal are calibrated;
                bigger points rest on more forecasts. Hover a point for its numbers.
              </CardDescription>
            </CardHeader>
            <CardContent>{curve.n ? <CalibrationChart bot={curve.bot} market={curve.market} /> : <Empty>No forecast has resolved yet.</Empty>}</CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">The same, as a table</CardTitle>
              <CardDescription>The bot&apos;s buckets and the market&apos;s, side by side.</CardDescription>
            </CardHeader>
            <CardContent>
              {curve.n === 0 ? (
                <Empty>No forecast has resolved yet.</Empty>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-xs">Stated P(Yes)</TableHead>
                      <TableHead className="text-right text-xs">Bot: n</TableHead>
                      <TableHead className="text-right text-xs">Bot: Yes rate</TableHead>
                      <TableHead className="text-right text-xs">Market: n</TableHead>
                      <TableHead className="text-right text-xs">Market: Yes rate</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {Array.from({ length: 10 }, (_, b) => b)
                      .filter((b) => curve.bot.some((p) => p.bucket === b) || curve.market.some((p) => p.bucket === b))
                      .map((b) => {
                        const bot = curve.bot.find((p) => p.bucket === b)
                        const market = curve.market.find((p) => p.bucket === b)
                        return (
                          <TableRow key={b}>
                            <TableCell className="text-xs tabular-nums">
                              {b * 10}–{b * 10 + 10}%
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">{bot?.n ?? "—"}</TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">{bot ? prob(bot.yesRate) : "—"}</TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">{market?.n ?? "—"}</TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">{market ? prob(market.yesRate) : "—"}</TableCell>
                          </TableRow>
                        )
                      })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Return by the price paid</CardTitle>
            <CardDescription>Closed positions by what one contract of the side held cost: does buying longshots or favorites pay? After fees.</CardDescription>
          </CardHeader>
          <CardContent>
            {buckets.length === 0 ? (
              <Empty>No closed positions yet.</Empty>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-xs">Price paid</TableHead>
                    <TableHead className="text-right text-xs">Closed</TableHead>
                    <TableHead className="text-right text-xs">Win rate</TableHead>
                    <TableHead className="text-right text-xs">Per contract</TableHead>
                    <TableHead className="text-right text-xs">Net P&L</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {buckets.map((b) => (
                    <TableRow key={b.bucket}>
                      <TableCell className="text-xs tabular-nums">{b.label}</TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">{b.n}</TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">{Math.round((b.wins / b.n) * 100)}%</TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">{edge(b.perContract)}</TableCell>
                      <TableCell className="text-right text-xs">
                        <Delta value={b.pnl} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </section>

      <section className="space-y-4">
        <SectionTitle>Kalshi&apos;s own calibration</SectionTitle>
        <p className="text-muted-foreground max-w-3xl text-sm">
          The engine&apos;s nightly study of Kalshi&apos;s settled markets: for each ten-cent price bucket some hours before the close, how often Yes happened, and what buying
          either side made per contract after the spread and $0.02 of fees. A prior for the agent and a sanity check on the models, not a trading model.
        </p>
        {!table ? (
          <Empty>The engine hasn&apos;t built the table yet (it does, nightly).</Empty>
        ) : (
          <>
            <nav className="flex flex-wrap gap-1 text-sm" aria-label="Calibration categories">
              {tableCategories.map((c) => (
                <Link
                  key={c}
                  href={`/analytics?cal=${encodeURIComponent(c)}`}
                  scroll={false}
                  className={cn("rounded-md px-2.5 py-1", c === calCategory ? "bg-muted text-foreground font-medium" : "text-muted-foreground hover:text-foreground")}
                >
                  {c === "all" ? "All" : (CATEGORY_LABEL[c as Category] ?? c)}
                </Link>
              ))}
            </nav>
            <div className="overflow-x-auto rounded-xl border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-xs">Yes price</TableHead>
                    {CALIBRATION_HORIZONS_H.map((h) => (
                      <TableHead key={h} className="text-right text-xs" colSpan={2}>
                        {h} h before the close
                      </TableHead>
                    ))}
                  </TableRow>
                  <TableRow>
                    <TableHead />
                    {CALIBRATION_HORIZONS_H.map((h) => [
                      <TableHead key={`${h}r`} className="text-right text-xs font-normal">
                        Yes rate (n)
                      </TableHead>,
                      <TableHead key={`${h}e`} className="text-right text-xs font-normal">
                        Buy Yes / No
                      </TableHead>,
                    ])}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {Array.from({ length: 10 }, (_, b) => (
                    <TableRow key={b}>
                      <TableCell className="text-xs tabular-nums">
                        {b * 10}–{b * 10 + 10}¢
                      </TableCell>
                      {CALIBRATION_HORIZONS_H.map((h) => {
                        const cell = calCategory ? table.cells[calCategory]?.[String(h)]?.[b] : null
                        return [
                          <TableCell key={`${h}r`} className="text-right font-mono text-xs tabular-nums">
                            {cell ? `${prob(cell.yes_rate)} (${num(cell.n, 0)})` : "—"}
                          </TableCell>,
                          <TableCell key={`${h}e`} className="text-right font-mono text-xs tabular-nums">
                            {cell ? `${edge(cell.ev_buy_yes)} / ${edge(cell.ev_buy_no)}` : "—"}
                          </TableCell>,
                        ]
                      })}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <p className="text-muted-foreground text-xs">
              {num(table.markets, 0)} settled markets · built {dayClock(table.built_at)}
            </p>
          </>
        )}
      </section>

      <section>
        <SectionTitle>News engine</SectionTitle>
        <div className="grid gap-4 lg:grid-cols-2">
          <NewsFunnelCard funnel={w.funnel} medianLatencyS={w.medianLatencyS} latencySamples={w.latencySamples} />
        </div>
      </section>
    </div>
  )
}
