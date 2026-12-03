/**
 * The PredictionMarketBot mark: lucide's Bot with a gauge for a face, the probability it puts on
 * every contract. Copied from PredictionMark in apps/landing/components/marks.tsx, so the landing
 * page's link lands on the logo the dashboard shows. Plain SVG with no hooks, so the header, the
 * share cards and the app icons (rendered by next/og) all draw the same shape. app/icon.svg and the
 * PNG icons in public/ copy these paths.
 */
export function BotMark({ className, size, color = "currentColor" }: { className?: string; size?: number; color?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 8V4H8" />
      <rect width="16" height="12" x="4" y="8" rx="2" />
      <path d="M2 14h2" />
      <path d="M20 14h2" />
      <path d="M8 16.5a4 4 0 0 1 8 0" />
      <path d="m12 16.5 2-2.5" />
    </svg>
  )
}
