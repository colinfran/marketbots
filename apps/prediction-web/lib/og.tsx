import { shareImages } from "@mb/web-kit/og"
import { BotMark } from "@/components/bot-mark"
import { BRAND_COLOR } from "./brand"
import { site } from "./site"

export { OG_SIZE } from "@mb/web-kit/og"

/** The mark in the brand color, whatever ink the template asks for (its tiles and cards are white). */
function BrandMark({ size }: { size: number; color: string }) {
  return <BotMark size={size} color={BRAND_COLOR} />
}

/** Share cards and app icons (@mb/web-kit/og) with PredictionMarketBot's mark. */
export const { ogCard, appIcon, appleIcon } = shareImages({ site, Mark: BrandMark })
