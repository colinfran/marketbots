import { load } from "cheerio"
import type { RawItem, SourceSpec } from "../types"

/**
 * AAA's national average gas price (gasprices.aaa.com, plain HTML, the settlement source of
 * Kalshi's KXAAAGAS* markets): one item a day with today's regular and diesel averages against
 * yesterday's, a week's and a month's. Tier 1: it is the number those markets settle on.
 */

export type AaaPrices = { asOf: string | null; rows: Record<string, number[]> }

const price = (s: string) => {
  const n = Number(s.replace(/[$,\s]/g, ""))
  return Number.isFinite(n) && n > 0 ? n : NaN
}

/** The page's averages table: row label ("Current Avg") → [regular, mid-grade, premium, diesel, E85]. */
export const parseAaa = (html: string): AaaPrices => {
  const $ = load(html)
  const rows: Record<string, number[]> = {}
  $("table tr").each((_, tr) => {
    const cells = $(tr)
      .find("td")
      .map((__, td) => $(td).text().trim())
      .get()
    if (cells.length >= 5 && /avg/i.test(cells[0])) rows[cells[0].replace(/\.$/, "")] = cells.slice(1).map(price)
  })
  const asOf = /Price as of\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i.exec($("body").text().replace(/\s+/g, " "))?.[1] ?? null
  return { asOf, rows }
}

const usd = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? "n/a" : `$${n.toFixed(3)}`)

/** Today's averages → one item a day (none when the table is missing). */
export const aaaItems = (p: AaaPrices): RawItem[] => {
  const cur = p.rows["Current Avg"]
  if (!cur || !Number.isFinite(cur[0])) return []
  const y = p.rows["Yesterday Avg"]
  const w = p.rows["Week Ago Avg"]
  const m = p.rows["Month Ago Avg"]
  const change = y && Number.isFinite(y[0]) ? cur[0] - y[0] : null
  return [
    {
      sourceId: `aaa:${p.asOf ?? "unknown"}`,
      title: `AAA national average gas price ${usd(cur[0])} (yesterday ${usd(y?.[0])}, week ago ${usd(w?.[0])}, month ago ${usd(m?.[0])}); diesel ${usd(cur[3])}`,
      url: "https://gasprices.aaa.com/",
      category: "macro_release",
      kind: "macro",
      polarity: 0,
      baseSeverity: 45,
      meta: { as_of: p.asOf, regular: cur[0], diesel: Number.isFinite(cur[3]) ? cur[3] : null, regular_change: change === null ? null : Math.round(change * 10_000) / 10_000 },
    },
  ]
}

export const AAA_SOURCE: SourceSpec = {
  id: "aaa:gas",
  kind: "html",
  url: "https://gasprices.aaa.com/",
  interval_s: 3_600,
  tier: 1,
  wire_kind: "macro",
  category_hint: "macro_release",
  default_enabled: true,
  note: "AAA national average gas and diesel prices (plain HTML, a new number once a day; KXAAAGAS* settle on it)",
  mapHtml: (html) => aaaItems(parseAaa(html)),
}
