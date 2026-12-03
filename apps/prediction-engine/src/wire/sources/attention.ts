import { metricSource } from "@mb/wire/metrics"
import { pageviewItems, pageviewRatio, pageviewsUrl, type Pageviews } from "@mb/wire/sources/attention"
import type { EntityIndex } from "../entities"
import type { SourceSpec } from "../types"
import { watched } from "./common"

/**
 * Wikipedia pageview spikes for the people and teams the bot holds or watches (the shared
 * attention helper, @mb/wire/sources/attention): yesterday's views at three times the 4-week median
 * → `sentiment_spike`, tier 3, context only. One entity per tick; the article is the entity's name
 * with underscores ("Patrick_Mahomes", "Kansas_City_Chiefs").
 */

/** Views a day below which a threefold day is a few clicks, not attention. */
const MIN_MEDIAN = 2_000

export const wikiArticle = (label: string) => label.trim().replace(/\s+/g, "_")

export const attentionSpec = (index: EntityIndex | null): SourceSpec => ({
  id: "wikipedia:attention",
  kind: "custom",
  url: "https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/<article>/daily/<from>/<to>",
  interval_s: 300,
  tier: 3,
  wire_kind: "sentiment",
  category_hint: "sentiment_spike",
  default_enabled: true,
  note: "Wikipedia pageview spikes (3× the 4-week median) for held and watched people and teams, one per tick",
  create: (spec, ctx) =>
    metricSource(spec, ctx, (w) => {
      let i = 0
      return async () => {
        const subjects = [...watched(ctx)].filter((e) => e.startsWith("person:") || e.startsWith("team:"))
        if (!subjects.length) return []
        const entity = subjects[i++ % subjects.length]
        const label = index?.label(entity)
        if (!label) return []
        const article = wikiArticle(label)
        const body = await ctx.fetch.json<Pageviews>(pageviewsUrl(article, ctx.now()), { conditional: false })
        const r = body ? pageviewRatio(body, MIN_MEDIAN) : null
        if (!r) return []
        // The shared helper starts a title with the symbol; an entity key reads better as its name.
        return pageviewItems({ key: entity, symbol: entity }, article, r, w, `https://en.wikipedia.org/wiki/${encodeURIComponent(article)}`).map((item) => ({ ...item, title: item.title.replace(`${entity}: `, `${label}: `) }))
      }
    }),
})
