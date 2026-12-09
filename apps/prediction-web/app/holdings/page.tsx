import { CATEGORY_LABEL, type Category } from "@mb/prediction-core/markets"
import type { Metadata } from "next"
import { Delta, Empty, PageHeader, PaperBadge, SectionTitle, Stat } from "@/components/bits"
import { PositionsTable } from "@/components/tables"
import { getViewer } from "@/lib/auth"
import { pct, usd } from "@/lib/format"
import { getLiveAccount, type LivePosition } from "@/lib/queries"
import { pageMetadata } from "@/lib/site"

export const metadata: Metadata = pageMetadata({
  title: "Current holdings",
  description:
    "What PredictionMarketBot holds right now in its paper account: every Kalshi Yes/No position by category and event, its cost, mark, unrealized P&L, payout if right, and the probability and thesis behind it.",
  path: "/holdings",
})

export default async function HoldingsPage() {
  const [viewer, live] = await Promise.all([getViewer(), getLiveAccount()])
  const equity = live?.equity ?? 0
  const share = (value: number) => (equity > 0 ? pct((value / equity) * 100, { sign: false, digits: 1 }) : "—")

  // By category, the largest first.
  const byCategory = new Map<Category, LivePosition[]>()
  for (const p of live?.positions ?? []) byCategory.set(p.category, [...(byCategory.get(p.category) ?? []), p])
  const cost = (ps: LivePosition[]) => ps.reduce((s, p) => s + p.cost_usd, 0)
  const groups = [...byCategory].sort(([, a], [, b]) => cost(b) - cost(a))

  return (
    <div className="space-y-8">
      <PageHeader
        title="Holdings"
        description="Everything the bot holds right now, marked at the bid it could sell for. A contract pays $1 if its side wins and nothing if it loses, so the most a position can lose is what it cost. Positions are held to settlement, unless the market all but rules one out: then the cut-loss rule sells it for what's left."
        action={<PaperBadge className="text-sm" />}
      />
      {!live ? (
        <Empty>No account data yet. It appears once the engine has started and synced with Alpaca.</Empty>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat
              label="Cost"
              value={usd(live.cost)}
              sub={
                <span className="text-muted-foreground">
                  {share(live.cost)} of equity · {live.positions.length} position{live.positions.length === 1 ? "" : "s"}
                </span>
              }
            />
            <Stat label="Value at the bid" value={usd(live.value)} sub={<span className="text-muted-foreground">cash {usd(live.cash)}</span>} />
            <Stat label="Unrealized" value={<Delta value={live.unrealized} className="text-2xl" />} sub={<Delta percent={live.cost > 0 ? (live.unrealized / live.cost) * 100 : null} />} />
            <Stat label="Pays if every side wins" value={usd(live.maxPayout)} sub={<span className="text-muted-foreground">{usd(live.maxPayout - live.cost, { sign: true })} over cost</span>} />
          </div>
          {groups.length === 0 ? (
            <Empty>No open positions.</Empty>
          ) : (
            groups.map(([category, positions]) => (
              <section key={category}>
                <SectionTitle
                  action={
                    <span className="text-muted-foreground text-xs tabular-nums">
                      cost {usd(cost(positions))} · pays up to {usd(positions.reduce((s, p) => s + p.payout_usd, 0))}
                    </span>
                  }
                >
                  {CATEGORY_LABEL[category] ?? category}
                </SectionTitle>
                <PositionsTable positions={positions} owner={viewer.owner} grouped />
              </section>
            ))
          )}
        </>
      )}
    </div>
  )
}
