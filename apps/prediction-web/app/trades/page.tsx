import type { Metadata } from "next"
import Link from "next/link"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@mb/ui/components/tabs"
import { Delta, PageHeader, PaperBadge, Stat } from "@/components/bits"
import { ClosedTable, TradesTable } from "@/components/tables"
import { getBooks } from "@/lib/queries"
import { pageMetadata } from "@/lib/site"

export const metadata: Metadata = pageMetadata({
  title: "Trade history",
  description:
    "Every Kalshi contract PredictionMarketBot bought and sold, and every position its market settled: realized profit and loss, win rate, and the probability behind each trade.",
  path: "/trades",
})

const TABS = ["closed", "fills", "settled"] as const

export default async function TradesPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const { tab } = await searchParams
  const { trades, closed } = await getBooks()
  const realized = closed.reduce((sum, c) => sum + c.pnl_usd, 0)
  const wins = closed.filter((c) => c.pnl_usd > 0)
  const losses = closed.filter((c) => c.pnl_usd < 0)
  const avg = (xs: typeof closed) => (xs.length ? xs.reduce((s, c) => s + c.pnl_usd, 0) / xs.length : null)
  const settled = closed.filter((c) => c.how === "settlement")
  const won = settled.filter((c) => c.won === true).length
  const lost = settled.filter((c) => c.won === false).length

  return (
    <div className="space-y-8">
      <PageHeader
        title="Trades"
        description={
          <>
            Every fill and every settlement. A position closes when the bot sells it or when its market settles: a winning contract pays $1.00, a losing one nothing. Realized
            P&L counts $0.02 of fees per contract on every buy and sale (Kalshi&apos;s and Alpaca&apos;s), and matches sales against the oldest contracts first. What the bot
            holds now is on{" "}
            <Link href="/holdings" className="text-foreground underline underline-offset-2">
              Holdings
            </Link>
            .
          </>
        }
        action={<PaperBadge className="text-sm" />}
      />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Realized P&L" value={<Delta value={realized} className="text-2xl" />} />
        <Stat label="Closed positions" value={closed.length} sub={<span className="text-muted-foreground">{trades.length} fills total</span>} />
        <Stat
          label="Win rate"
          value={closed.length ? `${Math.round((wins.length / closed.length) * 100)}%` : "—"}
          sub={
            <span className="text-muted-foreground">
              {wins.length} win{wins.length === 1 ? "" : "s"} · {losses.length} loss{losses.length === 1 ? "" : "es"} · settled: {won} won, {lost} lost
            </span>
          }
        />
        <Stat
          label="Avg win / avg loss"
          value={
            <span className="text-lg">
              <Delta value={avg(wins)} /> / <Delta value={avg(losses)} />
            </span>
          }
        />
      </div>
      <Tabs defaultValue={TABS.find((t) => t === tab) ?? "closed"}>
        <TabsList>
          <TabsTrigger value="closed">Closed positions</TabsTrigger>
          <TabsTrigger value="fills">Fills</TabsTrigger>
          <TabsTrigger value="settled">Settlements</TabsTrigger>
        </TabsList>
        <TabsContent value="closed" className="mt-4">
          <ClosedTable closed={closed.slice(0, 500)} />
        </TabsContent>
        <TabsContent value="fills" className="mt-4">
          <TradesTable trades={trades.slice(0, 500)} />
        </TabsContent>
        <TabsContent value="settled" className="mt-4">
          <ClosedTable closed={settled.slice(0, 500)} />
        </TabsContent>
      </Tabs>
    </div>
  )
}
