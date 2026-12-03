import type { Settings } from "@mb/prediction-core/settings"
import { CATEGORY_BASE, type WireCategory } from "@mb/prediction-core/wire"
import { Wire as WireOf, type ItemEvent as ItemEventOf, type WireDeps as WireDepsOf } from "@mb/wire/wire"
import { requestText } from "../util/http"

export type WireSettings = Settings["wire"]

export type ItemEvent = ItemEventOf<WireCategory>

export type WireDeps = Omit<WireDepsOf<WireCategory, WireSettings>, "categoryBase" | "request" | "enrich">

/**
 * The news engine (@mb/wire/wire) with the prediction bot's categories and their severity bases,
 * fetching through the engine's HTTP client, and asking the scraper for article text as its
 * "prediction" caller. Its symbols are entities (./entities.ts), not tickers.
 */
export class Wire extends WireOf<WireCategory, WireSettings> {
  constructor(d: WireDeps) {
    super({ ...d, categoryBase: CATEGORY_BASE, request: requestText, enrich: { client: "prediction" } })
  }
}
