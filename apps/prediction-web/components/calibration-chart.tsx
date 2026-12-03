import type { CalibrationPoint } from "@/lib/results"
import { prob } from "@/lib/format"

/**
 * The calibration curve: for each ten-point bucket of stated probabilities of Yes, how often Yes
 * happened. A calibrated forecaster's points sit on the dashed diagonal. The bot's probabilities in
 * the first categorical color, the market's prices (what it traded against) in the second; both
 * named in the legend, each point's numbers in its hover title, and the same numbers in the table
 * beside it. Plain SVG, rendered on the server.
 */

const SIZE = 320
const PAD = { left: 40, right: 12, top: 12, bottom: 34 }
const W = SIZE - PAD.left - PAD.right
const H = SIZE - PAD.top - PAD.bottom
const x = (p: number) => PAD.left + p * W
const y = (p: number) => PAD.top + (1 - p) * H
const TICKS = [0, 0.25, 0.5, 0.75, 1]

/** Marker radius by sample size: at least 4 (8 px across), at most 9. */
const radius = (n: number) => Math.min(9, 4 + Math.sqrt(n) / 2)

function Series({ points, name, className }: { points: CalibrationPoint[]; name: string; className: string }) {
  if (!points.length) return null
  const path = points.map((p, i) => `${i ? "L" : "M"}${x(p.meanP).toFixed(1)} ${y(p.yesRate).toFixed(1)}`).join(" ")
  return (
    <g className={className}>
      <path d={path} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" opacity={0.6} />
      {points.map((p) => (
        <circle key={p.bucket} cx={x(p.meanP)} cy={y(p.yesRate)} r={radius(p.n)} fill="currentColor" stroke="var(--card)" strokeWidth={2}>
          <title>{`${name}, ${Math.round(p.lo * 100)}–${Math.round(p.hi * 100)}%: stated ${prob(p.meanP)} on average, Yes happened ${prob(p.yesRate)} of the time (${p.n} forecast${p.n === 1 ? "" : "s"})`}</title>
        </circle>
      ))}
    </g>
  )
}

export function CalibrationChart({ bot, market }: { bot: CalibrationPoint[]; market: CalibrationPoint[] }) {
  return (
    <figure className="space-y-2">
      <ul className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <li className="flex items-center gap-1.5">
          <span className="bg-series-1 inline-block size-2.5 rounded-full" aria-hidden /> The bot&apos;s probabilities
        </li>
        <li className="flex items-center gap-1.5">
          <span className="bg-series-2 inline-block size-2.5 rounded-full" aria-hidden /> The market&apos;s prices
        </li>
        <li className="flex items-center gap-1.5">
          <span className="border-muted-foreground w-4 border-t border-dashed" aria-hidden /> Perfectly calibrated
        </li>
      </ul>
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="w-full max-w-sm" role="img" aria-label="Calibration: stated probability of Yes against how often Yes happened">
        {TICKS.map((t) => (
          <g key={t}>
            <line x1={x(0)} x2={x(1)} y1={y(t)} y2={y(t)} stroke="var(--chart-grid)" strokeDasharray="2 3" />
            <text x={PAD.left - 6} y={y(t)} dy="0.32em" textAnchor="end" fontSize={10} fill="var(--chart-axis)">
              {Math.round(t * 100)}%
            </text>
            <text x={x(t)} y={SIZE - PAD.bottom + 14} textAnchor="middle" fontSize={10} fill="var(--chart-axis)">
              {Math.round(t * 100)}%
            </text>
          </g>
        ))}
        <line x1={x(0)} y1={y(0)} x2={x(1)} y2={y(1)} stroke="var(--chart-axis)" strokeDasharray="4 4" />
        <text x={x(0.5)} y={SIZE - 4} textAnchor="middle" fontSize={10} fill="var(--chart-axis)">
          Stated probability of Yes
        </text>
        <text transform={`translate(10 ${y(0.5)}) rotate(-90)`} textAnchor="middle" fontSize={10} fill="var(--chart-axis)">
          How often Yes happened
        </text>
        <Series points={market} name="The market" className="text-series-2" />
        <Series points={bot} name="The bot" className="text-series-1" />
      </svg>
      <figcaption className="sr-only">
        {bot.map((p) => `The bot ${Math.round(p.lo * 100)}–${Math.round(p.hi * 100)}%: Yes ${prob(p.yesRate)} of ${p.n}.`).join(" ")}
      </figcaption>
    </figure>
  )
}
