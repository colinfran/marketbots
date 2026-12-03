import { HttpError } from "@mb/engine-kit/util/http"
import { crossingId, crossingMeta, metricSource, type MetricRule, type MetricWatcher } from "@mb/wire/metrics"
import { PollingSource } from "@mb/wire/poller"
import type { EntityIndex } from "../entities"
import type { RawItem, SourceSpec } from "../types"
import { entitiesIn } from "./sports"

/**
 * Entertainment sources with a parser of their own:
 *
 *   rt:scores       Rotten Tomatoes' Tomatometer of each film in an open KXRT market (the market's
 *                   settlement source), one film per tick: an item when the score moves 3 points or
 *                   appears for the first time. The film page's JSON-LD carries the score, so plain
 *                   HTML is enough (no headless render); robots.txt allows /m/ pages and disallows
 *                   /search, so the page is found by its slug (the title, lowercased, with
 *                   underscores), then with the year appended.
 *   netflix:top10   Netflix's weekly global Top 10 (Tudum's TSV): one item per list each week with
 *                   its top three, tagged with the shows and films the bot's markets name.
 */

// ── Rotten Tomatoes ─────────────────────────────────────────────────────────

const RT = "https://www.rottentomatoes.com"

/** "Dune: Part Three" → "dune_part_three"; "ZERO A.D.: The Birth of Christ" → "zero_ad_the_birth_of_christ". */
export const rtSlug = (title: string) =>
  title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’.]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")

export type RtScore = { name: string | null; score: number | null; reviews: number | null }

type LdRating = { name?: string; ratingValue?: string | number; reviewCount?: number; ratingCount?: number }

/** The Tomatometer from a film page's JSON-LD (null score: no score yet). */
export const parseRtPage = (html: string): RtScore => {
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const ld = JSON.parse(m[1]) as { name?: string; aggregateRating?: LdRating }
      const r = ld.aggregateRating
      if (!r) continue
      const score = Number(r.ratingValue)
      return { name: ld.name ?? null, score: r.ratingValue !== undefined && r.ratingValue !== "" && Number.isFinite(score) ? score : null, reviews: r.reviewCount ?? r.ratingCount ?? null }
    } catch {
      // Not the block we want.
    }
  }
  return { name: null, score: null, reviews: null }
}

const RT_RULE: MetricRule = { id: "tomatometer", kind: "change", windowMin: 14 * 24 * 60, points: 3 }

/** One film's score → an item when it moved 3 points (no score counts as 0, so a first score is a move too). */
export const rtItems = (film: { key: string; label: string; url: string }, s: RtScore, w: Pick<MetricWatcher, "observe">, now: Date): RawItem[] =>
  w.observe(`rt:${film.key}`, s.score ?? 0, now.getTime(), [RT_RULE]).map((c) => ({
    sourceId: crossingId(c),
    title:
      c.ref === 0
        ? `Rotten Tomatoes: ${film.label} gets its first Tomatometer score, ${Math.round(c.value)}% (${s.reviews ?? "?"} reviews)`
        : `Rotten Tomatoes: ${film.label} Tomatometer ${Math.round(c.value)}% (${s.reviews ?? "?"} reviews), from ${Math.round(c.ref!)}%`,
    url: film.url,
    symbols: [film.key],
    category: "entertainment" as const,
    tier: 1 as const,
    polarity: 0 as const,
    meta: { ...crossingMeta(c), reviews: s.reviews },
  }))

const DAY_MS = 86_400_000

export const rtSpec = (index: EntityIndex | null): SourceSpec => ({
  id: "rt:scores",
  kind: "custom",
  url: `${RT}/m/<film>`,
  interval_s: 300,
  tier: 1,
  wire_kind: "news",
  category_hint: "entertainment",
  default_enabled: true,
  note: "Rotten Tomatoes Tomatometer of the films in open KXRT markets (film page JSON-LD, one film per tick)",
  create: (spec, ctx) =>
    metricSource(
      spec,
      ctx,
      (w) => {
        let i = 0
        /** Film key → its page's slug, or when it was last not found. */
        const slugs = new Map<string, string | { missingAt: number }>()
        return async () => {
          const films = (index?.bySeries("KXRT") ?? []).filter((k) => k.startsWith("topic:"))
          if (!films.length) return []
          const key = films[i++ % films.length]
          const label = index?.label(key) ?? key
          const known = slugs.get(key)
          if (typeof known === "object" && ctx.now().getTime() - known.missingAt < DAY_MS) return []
          const base = rtSlug(label)
          const year = ctx.now().getUTCFullYear()
          for (const slug of typeof known === "string" ? [known] : [base, `${base}_${year}`, `${base}_${year - 1}`]) {
            try {
              const res = await ctx.fetch.get(`${RT}/m/${slug}`, { headers: { accept: "text/html" }, conditional: false })
              slugs.set(key, slug)
              return rtItems({ key, label, url: `${RT}/m/${slug}` }, parseRtPage(res.text), w, ctx.now())
            } catch (error) {
              if (!(error instanceof HttpError && error.status === 404)) throw error
            }
          }
          slugs.set(key, { missingAt: ctx.now().getTime() })
          return []
        }
      },
      { historyMs: 15 * DAY_MS },
    ),
})

// ── Netflix Top 10 ──────────────────────────────────────────────────────────

const NETFLIX_TSV = "https://www.netflix.com/tudum/top10/data/all-weeks-global.tsv"

export type NetflixRow = { week: string; category: string; rank: number; title: string; views: number | null }

/** The TSV's latest week (the file is newest first). */
export const parseNetflixTop10 = (tsv: string): NetflixRow[] => {
  const lines = tsv.split(/\r?\n/).filter(Boolean)
  const head = (lines.shift() ?? "").split("\t")
  const col = (name: string) => head.indexOf(name)
  const [w, c, r, show, season, views] = ["week", "category", "weekly_rank", "show_title", "season_title", "weekly_views"].map(col)
  const rows = lines.map((l) => l.split("\t"))
  const latest = rows[0]?.[w]
  return rows
    .filter((x) => x[w] === latest)
    .map((x) => ({
      week: x[w],
      category: x[c],
      rank: Number(x[r]),
      title: x[season] && x[season] !== "N/A" ? x[season] : x[show],
      views: Number.isFinite(Number(x[views])) && x[views] !== "" ? Number(x[views]) : null,
    }))
}

const millions = (n: number | null) => (n === null ? "?" : `${(n / 1e6).toFixed(1)}M`)

/** One item per list: its top three in the title, the whole ten in the summary. */
export const netflixItems = (rows: NetflixRow[], index: EntityIndex | null, ctx: Parameters<typeof entitiesIn>[2]): RawItem[] => {
  const lists = new Map<string, NetflixRow[]>()
  for (const r of rows) lists.set(r.category, [...(lists.get(r.category) ?? []), r])
  return [...lists].map(([category, list]) => {
    const sorted = list.sort((a, b) => a.rank - b.rank)
    const symbols = entitiesIn(sorted.map((x) => x.title).join(" | "), index, ctx)
    return {
      sourceId: `netflix:${sorted[0].week}:${category}`,
      title: `Netflix global Top 10, week of ${sorted[0].week}, ${category}: ${sorted
        .slice(0, 3)
        .map((x) => `${x.rank}. ${x.title} (${millions(x.views)} views)`)
        .join(", ")}`,
      summary: sorted.map((x) => `${x.rank}. ${x.title}`).join("; "),
      url: "https://www.netflix.com/tudum/top10",
      ...(symbols.length ? { symbols } : {}),
      category: "entertainment" as const,
      polarity: 0 as const,
      meta: { week: sorted[0].week, list: category },
    }
  })
}

export const netflixSpec = (index: EntityIndex | null): SourceSpec => ({
  id: "netflix:top10",
  kind: "custom",
  url: NETFLIX_TSV,
  interval_s: 6 * 3_600,
  tier: 2,
  category_hint: "entertainment",
  default_enabled: true,
  note: "Netflix's weekly global Top 10 (Tudum TSV, about 1 MB; conditional GET), one item per list",
  create: (spec, ctx) =>
    new PollingSource(spec, ctx, async () => {
      const res = await ctx.fetch.get(NETFLIX_TSV)
      return res.notModified ? null : netflixItems(parseNetflixTop10(res.text), index, ctx)
    }),
})
