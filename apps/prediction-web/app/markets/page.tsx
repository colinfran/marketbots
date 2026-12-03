import { CATEGORIES, CATEGORY_LABEL, type Category } from "@mb/prediction-core/markets"
import type { Metadata } from "next"
import Link from "next/link"
import { Button } from "@mb/ui/components/button"
import { Input } from "@mb/ui/components/input"
import { PageHeader } from "@/components/bits"
import { MarketsTable } from "@/components/tables"
import { num } from "@/lib/format"
import { getMarkets, MARKETS_PAGE_SIZE } from "@/lib/queries"
import { pageMetadata } from "@/lib/site"
import { cn } from "@/lib/utils"

export const metadata: Metadata = pageMetadata({
  title: "Prediction markets: Kalshi's open questions and the models' fair values",
  description:
    "The Kalshi markets PredictionMarketBot may trade: sports, politics, economics, weather, entertainment, crypto and more, with live Yes prices, 24-hour volume, closing times, and the fair value and edge where one of its models covers a market.",
  path: "/markets",
})

type SearchParams = Promise<Record<string, string | string[] | undefined>>

/** The page's address with some of its parameters changed (undefined removes one). */
const href = (current: Record<string, string | undefined>, change: Record<string, string | undefined>) => {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries({ ...current, ...change })) if (v) params.set(k, v)
  const qs = params.toString()
  return qs ? `/markets?${qs}` : "/markets"
}

export default async function MarketsPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams
  const one = (k: string) => (typeof sp[k] === "string" && sp[k] ? (sp[k] as string) : undefined)
  const category = CATEGORIES.find((c) => c === one("category")) as Category | undefined
  const q = one("q")?.trim().slice(0, 80) || undefined
  const page = Math.max(0, Math.floor(Number(one("page") ?? "1")) - 1 || 0)
  const { rows, total, categories, all, held, watched } = await getMarkets({ category, q, page })
  const current = { category, q }
  const pages = Math.max(1, Math.ceil(total / MARKETS_PAGE_SIZE))

  return (
    <div className="space-y-4">
      <PageHeader
        title="Markets"
        description="The universe: Kalshi's open markets the bot may trade (a category it trades, 15 minutes to 60 days from the close, a two-sided quote at most 6¢ wide, enough volume), refreshed every 10 minutes, plus anything it holds or watches. Prices are Kalshi's; the fair value and the edge after fees show where one of the bot's models covers a market. Tradable markets first, then the busiest."
      />
      <nav className="-mx-1 flex flex-wrap gap-1 text-sm" aria-label="Categories">
        <Link
          href={href(current, { category: undefined, page: undefined })}
          className={cn("rounded-md px-2.5 py-1", !category ? "bg-muted text-foreground font-medium" : "text-muted-foreground hover:text-foreground")}
          aria-current={!category ? "page" : undefined}
        >
          All <span className="text-muted-foreground text-xs tabular-nums">{num(all.total, 0)}</span>
        </Link>
        {categories.map((c) => (
          <Link
            key={c._id}
            href={href(current, { category: c._id, page: undefined })}
            className={cn("rounded-md px-2.5 py-1", category === c._id ? "bg-muted text-foreground font-medium" : "text-muted-foreground hover:text-foreground")}
            aria-current={category === c._id ? "page" : undefined}
          >
            {CATEGORY_LABEL[c._id] ?? c._id} <span className="text-muted-foreground text-xs tabular-nums">{num(c.total, 0)}</span>
          </Link>
        ))}
      </nav>
      <form method="get" action="/markets" className="flex flex-wrap items-center gap-2">
        {category && <input type="hidden" name="category" value={category} />}
        <Input name="q" defaultValue={q ?? ""} placeholder="Search: a team, a city, a ticker…" maxLength={80} className="w-72 max-w-full" aria-label="Search markets" />
        <Button type="submit" size="sm" variant="outline">
          Search
        </Button>
        {q && (
          <Link href={href(current, { q: undefined, page: undefined })} className="text-muted-foreground text-xs underline underline-offset-2">
            Clear
          </Link>
        )}
        <span className="text-muted-foreground ml-auto text-xs tabular-nums">
          {num(total, 0)} market{total === 1 ? "" : "s"}
          {total > MARKETS_PAGE_SIZE ? ` · page ${page + 1} of ${pages}` : ""}
        </span>
      </form>
      <MarketsTable markets={rows} held={held} watched={watched} showCategory={!category} />
      {pages > 1 && (
        <div className="flex items-center justify-between text-sm">
          {page > 0 ? (
            <Link href={href(current, { page: page > 1 ? String(page) : undefined })} className="hover:underline">
              ← Previous
            </Link>
          ) : (
            <span />
          )}
          {page + 1 < pages && (
            <Link href={href(current, { page: String(page + 2) })} className="hover:underline">
              Next →
            </Link>
          )}
        </div>
      )}
    </div>
  )
}
