import { load } from "cheerio"
import { PollingSource } from "@mb/wire/poller"
import type { RawItem, SourceSpec } from "../types"

/**
 * The Supreme Court's opinions (supremecourt.gov, "Opinions of the Court" for the current term):
 * a table of the term's slip opinions, newest first. Each new row is an item (legal_ruling, tier 1,
 * market-wide so it is kept even when no tracked entity names it); the holding summary the page
 * gives in each link's title becomes the item's summary. The page carries no time of day, so an
 * item is dated when it is first seen (the first poll after a start is a backfill and never triggers).
 */

const BASE = "https://www.supremecourt.gov"

/** The October term a date falls in, as the page's two-digit path segment (2026-12-02 → "26", 2027-03-01 → "26"). */
export const termOf = (now: Date) => String((now.getUTCMonth() >= 9 ? now.getUTCFullYear() : now.getUTCFullYear() - 1) % 100).padStart(2, "0")

export const scotusUrl = (now: Date) => `${BASE}/opinions/slipopinion/${termOf(now)}`

/** The slip-opinion table → items. */
export const scotusItems = (html: string): RawItem[] => {
  const $ = load(html)
  const items: RawItem[] = []
  $("table.table-bordered tr").each((_, tr) => {
    const cells = $(tr).find("td")
    if (cells.length < 4) return
    const date = cells.eq(1).text().trim()
    const docket = cells.eq(2).text().trim()
    const link = cells.eq(3).find("a").first()
    const name = link.text().trim()
    if (!name || !docket) return
    const href = link.attr("href")
    const author = cells.eq(4).text().trim()
    items.push({
      sourceId: `scotus:${docket}`,
      title: `Supreme Court opinion: ${name} (${docket})${author === "PC" ? ", per curiam" : ""}`,
      summary: link.attr("title")?.trim() || null,
      url: href ? new URL(href, BASE).toString() : null,
      category: "legal_ruling",
      marketWide: true,
      meta: { docket, date, author: author || null },
    })
  })
  return items
}

export const SCOTUS_SOURCE: SourceSpec = {
  id: "scotus:opinions",
  kind: "custom",
  url: `${BASE}/opinions/slipopinion/`,
  interval_s: 600,
  tier: 1,
  category_hint: "legal_ruling",
  default_enabled: true,
  note: "Supreme Court slip opinions of the current term (HTML table; the term's page by date)",
  create: (spec, ctx) =>
    new PollingSource(spec, ctx, async () => {
      const res = await ctx.fetch.get(scotusUrl(ctx.now()), { headers: { accept: "text/html" } })
      return res.notModified ? null : scotusItems(res.text)
    }),
}

/** Politics outlets (RSS, checked 2026-12-02). Politico's politics feed, not stock's economy one. */
export const POLITICS_FEEDS: [string, string, number][] = [
  ["rss:politico", "https://rss.politico.com/politics-news.xml", 180],
  ["rss:thehill", "https://thehill.com/news/feed/", 180],
  ["rss:npr_politics", "https://feeds.npr.org/1014/rss.xml", 300],
  // About a megabyte a poll (no conditional answers): every 10 minutes.
  ["rss:axios", "https://api.axios.com/feed/", 600],
]
