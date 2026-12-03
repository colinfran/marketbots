import { EngineCard as EngineCardShell } from "@mb/ui/engine-card"
import { ago, num } from "@/lib/format"
import type { EngineSummary } from "@/lib/queries"

/** The engine at a glance (@mb/ui/engine-card) with the prediction bot's rows: Alpaca and Kalshi. */
export function EngineCard({ engine, aiCallTimes }: { engine: EngineSummary; aiCallTimes: number[] }) {
  const s = engine.status
  const rows: [string, React.ReactNode][] = s
    ? [
        ["Alpaca", s.broker.configured ? s.broker.rest : "no keys"],
        ["Kalshi", s.kalshi.state],
        ["Markets", `${num(s.kalshi.tradable, 0)} tradable of ${num(s.kalshi.markets, 0)}`],
        ["Watched", num(s.kalshi.watched, 0)],
        ["Last universe", ago(s.kalshi.last_universe_at)],
      ]
    : []
  const error = s ? (s.broker.last_error ?? s.kalshi.last_error) : null
  return <EngineCardShell engine={engine} aiCallTimes={aiCallTimes} rows={rows} note={error ? <p className="text-loss line-clamp-2 text-xs">{error}</p> : undefined} />
}
