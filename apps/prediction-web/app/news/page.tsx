import type { Metadata } from "next"
import Link from "next/link"
import { Button } from "@mb/ui/components/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@mb/ui/components/card"
import { Input } from "@mb/ui/components/input"
import { TableCell } from "@mb/ui/components/table"
import { LocalDayCount } from "@mb/ui/local-day-count"
import { WireSourcesSection } from "@mb/ui/system-health"
import { LiveWireList, SourceHealthStrip, TriggerList } from "@mb/ui/wire"
import { PageHeader, SectionTitle } from "@/components/bits"
import { getViewer } from "@/lib/auth"
import { titleCase, wireSource } from "@/lib/format"
import { getEngine, getSettings, getTriggerTimes, getWireFacets, getWireItems, getWireTriggers } from "@/lib/queries"
import { pageMetadata } from "@/lib/site"

export const metadata: Metadata = pageMetadata({
  title: "Prediction market news engine",
  description:
    "What PredictionMarketBot's own news engine sees around the clock: sports news and injuries, politics, rulings, the Fed and economic releases, weather alerts and forecasts, entertainment, and the triggers that wake the AI agent.",
  path: "/news",
})

type SearchParams = Promise<Record<string, string | string[] | undefined>>

/** An entity, as the news engine tags items: `team:nfl:kc`, `person:donald-trump`, `city:lax`, `asset:btc`. */
const ENTITY = /^[a-z]+:[a-z0-9:-]{1,80}$/

export default async function NewsPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams
  const one = (k: string) => (typeof sp[k] === "string" && sp[k] ? (sp[k] as string) : undefined)
  const symbol = one("symbol")?.trim().toLowerCase()
  const filter = { symbol: symbol && ENTITY.test(symbol) ? symbol : undefined, category: one("category"), source: one("source"), minSeverity: one("min") ? Number(one("min")) || undefined : undefined }
  const filtered = Object.values(filter).some((v) => v !== undefined)
  const [viewer, items, triggers, facets, engine, settings, triggerTimes] = await Promise.all([
    getViewer(),
    getWireItems({ ...filter, limit: 150 }),
    getWireTriggers(40),
    getWireFacets(),
    getEngine(),
    getSettings(),
    getTriggerTimes(),
  ])
  const wire = engine.status?.wire ?? null
  const t = settings.wire.thresholds
  const levels = new Map([
    [String(t.annotate), "annotate"],
    [String(t.review), "review"],
    [String(t.evaluate), "evaluate"],
    [String(t.critical), "critical"],
  ])

  return (
    <div className="space-y-8">
      <PageHeader
        title="News"
        description="The bot's own news engine reads sports news and injury reports, politics and court rulings, the Fed and economic releases, weather alerts and forecast changes, entertainment and launches around the clock, and stamps each item with when it first saw it. Items are tagged with the teams, people, places and assets they name, which map to the markets on them. What names a market the bot holds, or is out of the ordinary, wakes the agent."
      />
      {/* The owner sees every source with its notes and errors; everyone else, one dot per source. */}
      {wire && viewer.owner ? (
        <WireSourcesSection
          wire={wire}
          triggerTimes={triggerTimes}
          note={(w) => (
            <TableCell className="max-w-xs text-xs" title={[w.detail, w.last_error].filter(Boolean).join(" · ")}>
              {w.detail && <p className="text-muted-foreground truncate">{w.detail}</p>}
              {w.last_error && <p className="text-loss truncate">{w.last_error}</p>}
            </TableCell>
          )}
        />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">News engine</CardTitle>
            <CardDescription>
              {wire ? (
                <>
                  Mode {wire.mode} · {wire.items_last_hour} items in the last hour · <LocalDayCount times={triggerTimes} /> triggers today
                </>
              ) : (
                "The engine hasn't reported news-engine health yet."
              )}
            </CardDescription>
          </CardHeader>
          {wire && (
            <CardContent>
              <SourceHealthStrip sources={wire.sources} />
            </CardContent>
          )}
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <section className="min-w-0 lg:col-span-2">
          <SectionTitle>What our feeds saw (last 72 h)</SectionTitle>
          <form method="get" className="mb-3 flex flex-wrap items-end gap-2 text-sm">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Entity</span>
              <Input name="symbol" defaultValue={filter.symbol ?? ""} placeholder="team:nfl:kc" maxLength={80} autoCapitalize="none" className="w-40 font-mono" />
            </label>
            <Select name="category" label="Category" value={filter.category} options={facets.categories} format={titleCase} />
            <Select name="source" label="Source" value={filter.source} options={facets.sources} format={(s) => wireSource(s)} />
            <Select name="min" label="Min severity" value={filter.minSeverity ? String(filter.minSeverity) : undefined} options={[...levels.keys()]} format={(v) => `${v}+ (${levels.get(v)})`} />
            <Button type="submit" size="sm" variant="outline">
              Filter
            </Button>
            {filtered && (
              <Link href="/news" className="text-muted-foreground text-xs underline underline-offset-2">
                Clear
              </Link>
            )}
          </form>
          <LiveWireList initial={items} filter={filter} />
        </section>
        <section className="min-w-0">
          <SectionTitle>Triggers</SectionTitle>
          <p className="text-muted-foreground mb-2 text-xs">
            When an item is out of the ordinary, it wakes the agent. Suppressed triggers show why they were held back.
          </p>
          <TriggerList triggers={triggers} />
        </section>
      </div>
    </div>
  )
}

function Select({ name, label, value, options, format = (v: string) => v }: { name: string; label: string; value?: string; options: string[]; format?: (v: string) => string }) {
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <select name={name} defaultValue={value ?? ""} className="bg-background h-8 rounded-md border px-2 text-sm">
        <option value="">Any</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {format(o)}
          </option>
        ))}
      </select>
    </label>
  )
}
