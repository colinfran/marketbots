"use client"

import { MARKET_TZ } from "@mb/prediction-core/time"
import { CumulativePnlChart as SharedCumulativePnlChart, EquityChart as SharedEquityChart, PnlChart, PriceChart as SharedPriceChart, type ChartLevel, type PnlDay, type TooltipRow } from "@mb/ui/charts"
import { zonedFormat } from "@mb/ui/lib/format"
import { useMemo, useState } from "react"
import { contracts, pct, price, TIME_ZONE, usd } from "@/lib/format"
import type { PriceRange, PriceRow } from "@/lib/queries"

/**
 * PredictionMarketBot's charts: the shared ones (@mb/ui/charts) with the bot's data and formats.
 * Times, on the axis and in tooltips, are in the owner's time zone (lib/format TIME_ZONE); a day is
 * the New York day. A market's chart is its Yes price (the market's probability), in cents.
 */

const { dateTime } = zonedFormat(TIME_ZONE)

/** Equity axes span at least 0.4% of the value, so moves of a few cents don't look like swings. */
const MIN_SPAN = 0.004

type Point = { t: number; equity: number }

export function EquityChart({ series, baseline }: { series: { key: string; label: string; points: Point[] }[]; baseline: number }) {
  const [range, setRange] = useState(series.find((s) => s.points.length > 1)?.key ?? series[0]?.key ?? "")
  const current = series.find((s) => s.key === range) ?? series[0]
  const points = current?.points ?? []
  const last = points.at(-1)?.equity
  // Only pull the starting-balance line into view when it's near the data; otherwise it flattens the curve.
  const near = last !== undefined && Math.abs(baseline - last) / baseline < 0.25
  return (
    <SharedEquityChart
      points={points}
      baseline={baseline}
      fitBaseline={near}
      minSpan={MIN_SPAN}
      height={256}
      timeZone={TIME_ZONE}
      dateTime={dateTime}
      empty="Not enough history yet."
      tabs={{ value: range, options: series.map((s) => ({ key: s.key, label: s.label })), onChange: setRange }}
      rows={(p, first) => [
        ["Equity", usd(p.equity)],
        ["vs range start", first.equity ? pct(((p.equity - first.equity) / first.equity) * 100) : "—"],
        [`vs ${usd(baseline, { whole: true })} start`, pct(((p.equity - baseline) / baseline) * 100)],
      ]}
    />
  )
}

export function DailyPnlChart({ days }: { days: PnlDay[] }) {
  return (
    <PnlChart
      days={days}
      height={192}
      maxBarSpacing={30}
      timeZone={MARKET_TZ}
      empty="No completed days yet."
      formatDay={(d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })}
    />
  )
}

export function CumulativePnlChart({ points }: { points: { t: number; symbol: string; pnl: number; cum: number }[] }) {
  return <SharedCumulativePnlChart points={points} height={224} timeZone={TIME_ZONE} dateTime={dateTime} empty="No closed positions yet." />
}

export type PriceLevel = ChartLevel

type Bar = { t: number; close: number; row: PriceRow }
type Mark = { t: number; side: "buy" | "sell"; price: number }

/** The Yes price as the bot sees it in cents; the Yes price of a No fill is 1 − its price. */
const yesPrice = (fill: { outcome: "yes" | "no"; price: number }) => (fill.outcome === "yes" ? fill.price : 1 - fill.price)

/** A market's Yes price over time, with the bot's fills at the Yes price they correspond to. */
export function PriceChart({ title, ranges, levels }: { title: string; ranges: PriceRange[]; levels: PriceLevel[] }) {
  const [range, setRange] = useState(ranges.find((r) => r.rows.length > 1)?.key ?? ranges[0]?.key ?? "")
  const current = ranges.find((r) => r.key === range) ?? ranges[0]
  const rows = useMemo(() => current?.rows ?? [], [current])
  const bars = useMemo(() => rows.map((row): Bar => ({ t: row.t, close: row.p, row })), [rows])
  // ▲ for a Yes buy or a No sale (both bet the price up), ▼ for the reverse, at the Yes price.
  const marks = useMemo(
    () => rows.flatMap((r) => r.fills.map((f): Mark => ({ t: r.t, side: (f.side === "buy") === (f.outcome === "yes") ? "buy" : "sell", price: yesPrice(f) }))),
    [rows],
  )
  return (
    <SharedPriceChart
      label={`${title}: Yes price`}
      kind="line"
      bars={bars}
      empty="No price history for this range yet."
      tabs={{ value: range, options: ranges.map((r) => ({ key: r.key, label: r.label })), onChange: setRange }}
      marks={marks}
      levels={levels}
      fitLevels
      minSpan={0.05}
      price={price}
      height={288}
      timeZone={TIME_ZONE}
      intraday={current?.intraday ?? true}
      tooltip={({ t, close, row }) => ({
        title: dateTime(t),
        rows: [
          ["Yes price", price(close)],
          ...row.fills.map((f, i): TooltipRow => [
            `${f.side === "buy" ? "Bought" : "Sold"} ${f.outcome === "yes" ? "Yes" : "No"}`,
            `${contracts(f.qty)} @ ${price(f.price)}${f.realized_pnl !== null ? ` · ${usd(f.realized_pnl, { sign: true })}` : ""}${row.fills.length > 1 ? ` #${i + 1}` : ""}`,
          ]),
        ],
      })}
    />
  )
}
