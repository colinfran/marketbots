import { PaperBadge as SharedPaperBadge, StatusBadge as SharedStatusBadge, SymbolLink as SharedSymbolLink, TONE } from "@mb/ui/bits"
import { Badge } from "@mb/ui/components/badge"
import { CATEGORY_LABEL, type Category } from "@mb/prediction-core/markets"
import Link from "next/link"
import { marketHref, outcomeLabel } from "@/lib/format"
import { cn } from "@/lib/utils"

/** Small presentational pieces: the shared ones (@mb/ui/bits) and the prediction bot's own. */

export { ActionBadge, Delta, Empty, KV, PageHeader, SectionTitle, Stat } from "@mb/ui/bits"

/** The bot's colors where they differ from the shared map: a won settlement is good, a lost one bad, a void one neutral. */
export const STATUS_STYLES: Record<string, string> = { won: TONE.good, lost: TONE.bad, void: "", tradable: TONE.good, tracked: "", settled: "" }

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  return <SharedStatusBadge status={status} label={label} styles={STATUS_STYLES} />
}

/** A market's ticker that links to its page. */
export function SymbolLink({ symbol, className }: { symbol: string; className?: string }) {
  return <SharedSymbolLink symbol={symbol} href={marketHref(symbol)} className={className} />
}

/** A market's question that links to its page, with its ticker underneath. */
export function MarketLink({ symbol, title, sub, className }: { symbol: string; title?: string | null; sub?: string | null; className?: string }) {
  return (
    <span className={cn("flex min-w-0 flex-col", className)}>
      <Link href={marketHref(symbol)} className="font-medium hover:underline">
        {title || symbol}
      </Link>
      {sub && <span className="text-muted-foreground text-xs">{sub}</span>}
      {title && <span className="text-muted-foreground truncate font-mono text-[11px]">{symbol}</span>}
    </span>
  )
}

/** Which side a position or order is on. Yes and No each get their own color, neither of them a P&L color. */
export function OutcomeBadge({ outcome, className }: { outcome: string | null | undefined; className?: string }) {
  if (outcome !== "yes" && outcome !== "no") return <span className="text-muted-foreground">—</span>
  return (
    <Badge variant="outline" className={cn("font-mono uppercase", outcome === "yes" ? "bg-series-1/10 text-series-1 border-transparent" : "bg-series-2/10 text-series-2 border-transparent", className)}>
      {outcomeLabel(outcome)}
    </Badge>
  )
}

export function CategoryBadge({ category }: { category: Category | string | null | undefined }) {
  if (!category) return null
  return (
    <Badge variant="secondary" className="font-normal">
      {CATEGORY_LABEL[category as Category] ?? category}
    </Badge>
  )
}

export function PaperBadge({ className }: { className?: string }) {
  return <SharedPaperBadge title="Every order goes to an Alpaca paper account. No real money." className={className} />
}
