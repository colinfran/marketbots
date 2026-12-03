/**
 * The PredictionMarketBot robot mark: a dome head with a visor, an antenna and two ears, in the
 * outline style of StockMarketBot's lucide Bot. Copied from PredictionMark in
 * apps/landing/components/marks.tsx, so the landing page's link lands on the logo the dashboard
 * shows. Plain SVG with no hooks, so the header, the share cards and the app icons (rendered by
 * next/og) all draw the same shape. app/icon.svg and the PNG icons in public/ copy these paths.
 */
export function BotMark({ className, size, color = "currentColor" }: { className?: string; size?: number; color?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 6V3" />
      <path d="M5 13a7 7 0 0 1 14 0v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Z" />
      <path d="M2 13v3" />
      <path d="M22 13v3" />
      <rect width="8" height="4" x="8" y="10.5" rx="2" />
    </svg>
  )
}
