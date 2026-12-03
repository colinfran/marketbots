import { CATEGORY_LABEL, type Category } from "@mb/prediction-core/markets"
import { formatDay } from "@mb/prediction-core/time"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { EpisodeTable } from "@mb/ui/agent"
import { Delta, SectionTitle, Stat } from "@/components/bits"
import { ClosedTable, DecisionsTable, TradesTable } from "@/components/tables"
import { collections } from "@/lib/db"
import { pct, usd } from "@/lib/format"
import { getDay } from "@/lib/queries"
import { pageMetadata } from "@/lib/site"

const DAY = /^\d{4}-\d{2}-\d{2}$/

export async function generateMetadata({ params }: { params: Promise<{ day: string }> }): Promise<Metadata> {
  const { day } = await params
  if (!DAY.test(day)) return { title: "Day not found", robots: { index: false } }
  const stats = await (await collections()).dailyStats.findOne({ _id: day }).catch(() => null)
  const result = stats ? `finished the day ${usd(stats.pnl, { sign: true })} (${pct(stats.pnl_pct)}) with ${stats.won} settlements won and ${stats.lost} lost` : "day in progress"
  return pageMetadata({
    title: `Trading journal: ${formatDay(day)}`,
    description: `PredictionMarketBot ${result} on ${formatDay(day)}. Every episode of the AI agent, decision, trade and settlement of the day.`,
    path: `/journal/${day}`,
  })
}

export default async function DayPage({ params }: { params: Promise<{ day: string }> }) {
  const { day } = await params
  if (!DAY.test(day)) notFound()
  const { stats, episodes, decisions, trades, closed } = await getDay(day)
  const realized = closed.reduce((sum, c) => sum + c.pnl_usd, 0)
  const categories = stats ? (Object.entries(stats.by_category) as [Category, { pnl: number; settled: number; won: number }][]).sort(([, a], [, b]) => b.pnl - a.pnl) : []

  return (
    <div className="space-y-8">
      <div>
        <Link href="/journal" className="text-muted-foreground text-sm hover:underline">
          ← Journal
        </Link>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight">{formatDay(day)}</h1>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Day P&L" value={stats ? <Delta value={stats.pnl} className="text-2xl" /> : "In progress"} sub={stats && <Delta percent={stats.pnl_pct} />} />
        <Stat label="End equity" value={stats ? usd(stats.end_equity) : "—"} sub={stats && <span className="text-muted-foreground">started {usd(stats.start_equity)}</span>} />
        <Stat label="Realized" value={<Delta value={realized} className="text-2xl" />} sub={<span className="text-muted-foreground">{trades.length} fills · {stats ? `${usd(stats.fees)} fees` : "fees counted"}</span>} />
        <Stat
          label="Settled: won / lost"
          value={stats ? `${stats.won} / ${stats.lost}` : "—"}
          sub={stats?.best && <span className="text-muted-foreground">best {stats.best.title || stats.best.symbol} {usd(stats.best.pnl, { sign: true })}</span>}
        />
      </div>

      {categories.length > 0 && (
        <p className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {categories.map(([c, v]) => (
            <span key={c}>
              {CATEGORY_LABEL[c] ?? c}: <Delta value={v.pnl} /> ({v.won}/{v.settled} won)
            </span>
          ))}
        </p>
      )}

      <section>
        <SectionTitle>The agent</SectionTitle>
        <EpisodeTable rows={episodes} />
      </section>
      <section>
        <SectionTitle>Decisions</SectionTitle>
        <DecisionsTable decisions={decisions} />
      </section>
      <section>
        <SectionTitle>Fills</SectionTitle>
        <TradesTable trades={trades} showDay={false} />
      </section>
      <section>
        <SectionTitle>Closed positions</SectionTitle>
        <ClosedTable closed={closed} showDay={false} />
      </section>
    </div>
  )
}
