import type { FeedHealth } from "@mb/prediction-core/db"
import type { EngineEvent } from "@mb/prediction-core/events"
import { Card, CardContent, CardHeader, CardTitle } from "@mb/ui/components/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@mb/ui/components/table"
import { AiHealthCard, DatabaseStorageCard, EngineHealthCard, HealthDot, HistoryHealthCard, ProblemsSection, ServerHealthCard, StreamHealthCard, WireSourcesSummary } from "@mb/ui/system-health"
import { Empty, KV, SectionTitle } from "@/components/bits"
import { ago, dayClock, num, titleCase } from "@/lib/format"
import type { EngineSummary, getDatabaseStorage } from "@/lib/queries"
import { cn } from "@/lib/utils"

/** What each model input is, for the feeds table. */
const FEED_LABEL: Record<string, string> = {
  espn: "ESPN scoreboards (sportsbook lines, game state)",
  odds_api: "The Odds API (sportsbook lines)",
  oddsapi: "The Odds API (sportsbook lines)",
  polymarket: "Polymarket (second opinion)",
  open_meteo: "Open-Meteo ensembles",
  openmeteo: "Open-Meteo ensembles",
  nws: "National Weather Service",
  kraken: "Kraken ticker (BTC, ETH)",
  yahoo: "Yahoo quotes (indices)",
}

const feedOk = (f: FeedHealth) => f.state === "ok" || f.state === "disabled"

/** Health of the engine and everything it depends on (@mb/ui/system-health), with Alpaca's card, Kalshi's and the models' inputs. */
export function SystemHealth({
  engine,
  problems,
  storage,
  aiCallTimes,
  triggerTimes,
}: {
  engine: EngineSummary
  problems: EngineEvent[]
  storage: Awaited<ReturnType<typeof getDatabaseStorage>>
  aiCallTimes: number[]
  triggerTimes: number[]
}) {
  const s = engine.status
  const feeds = Object.entries(s?.feeds ?? {}).sort(([a], [b]) => a.localeCompare(b))
  return (
    <div className="space-y-8">
      {!s ? (
        <Empty>The engine has never reported in. Check that the Docker container is running and can reach MongoDB.</Empty>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            <EngineHealthCard
              engine={{ ...engine, status: s }}
              dateTime={dayClock}
              activity={
                <>
                  {titleCase(s.cycle_state)}
                  {s.current_task ? ` · ${s.current_task}` : ""}
                </>
              }
            />
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <HealthDot ok={s.broker.configured && s.broker.rest === "ok"} /> Alpaca (paper)
                </CardTitle>
              </CardHeader>
              <CardContent>
                <KV label="Keys">{s.broker.configured ? "set" : "not set: everything runs but trading"}</KV>
                <KV label="REST API">{s.broker.rest}</KV>
                <KV label="Last OK request">{ago(s.broker.last_ok_at)}</KV>
                <KV label="Trade updates">{s.broker.trade_stream.state}</KV>
                {[s.broker.last_error, s.broker.trade_stream.last_error].filter(Boolean).map((e, i) => (
                  <p key={i} className="text-loss mt-2 line-clamp-3 text-xs">
                    {e}
                  </p>
                ))}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <HealthDot ok={s.kalshi.state === "ok"} /> Kalshi (market data)
                </CardTitle>
              </CardHeader>
              <CardContent>
                <KV label="State">{s.kalshi.state}</KV>
                <KV label="Markets in the universe">{num(s.kalshi.markets, 0)}</KV>
                <KV label="Tradable">{num(s.kalshi.tradable, 0)}</KV>
                <KV label="Quotes polled every 15 s">{num(s.kalshi.watched, 0)}</KV>
                <KV label="Last universe">{ago(s.kalshi.last_universe_at)}</KV>
                <KV label="Last OK request">{ago(s.kalshi.last_ok_at)}</KV>
                {s.kalshi.detail && <p className="text-muted-foreground mt-2 text-xs">{s.kalshi.detail}</p>}
                {s.kalshi.last_error && <p className="text-loss mt-2 line-clamp-3 text-xs">{s.kalshi.last_error}</p>}
              </CardContent>
            </Card>
            <AiHealthCard ai={s.ai} model={s.agent?.model ?? null} callTimes={aiCallTimes} />
            <ServerHealthCard system={s.system} />
            {s.history && <HistoryHealthCard history={s.history} />}
            <DatabaseStorageCard storage={storage} />
            <StreamHealthCard status={s} />
          </div>

          <section>
            <SectionTitle>The models&apos; inputs</SectionTitle>
            {feeds.length === 0 ? (
              <Empty>The engine hasn&apos;t reported its model inputs yet.</Empty>
            ) : (
              <div className="overflow-x-auto rounded-xl border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Feed</TableHead>
                      <TableHead>State</TableHead>
                      <TableHead className="text-right">Last OK</TableHead>
                      <TableHead>Note</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {feeds.map(([name, f]) => (
                      <TableRow key={name}>
                        <TableCell className="text-sm">
                          <span className="inline-flex items-center gap-2">
                            <HealthDot ok={feedOk(f)} />
                            {FEED_LABEL[name] ?? name}
                          </span>
                        </TableCell>
                        <TableCell className="font-mono text-xs">{f.state}</TableCell>
                        <TableCell className="text-muted-foreground text-right text-xs whitespace-nowrap">{ago(f.last_ok_at)}</TableCell>
                        <TableCell className="max-w-md text-xs whitespace-normal" title={[f.detail, f.last_error].filter(Boolean).join(" · ")}>
                          {f.detail && <p className="text-muted-foreground line-clamp-2">{f.detail}</p>}
                          {f.last_error && <p className={cn("line-clamp-2", "text-loss")}>{f.last_error}</p>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </section>

          {s.wire && <WireSourcesSummary wire={s.wire} triggerTimes={triggerTimes} />}
        </>
      )}

      <ProblemsSection problems={problems} dateTime={dayClock} timeClassName="w-36" />
    </div>
  )
}
