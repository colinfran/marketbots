import { describe, it } from "vitest"
import { buildCatalog } from "../../src/wire/catalog"
import { EntityIndex } from "../../src/wire/entities"
import type { SourceSpec } from "../../src/wire/types"
import { MARKETS } from "../wire/markets"
import { matchJson } from "./snapshot"

/**
 * The news engine's source catalog: every entry as buildCatalog makes it for main.ts (with the
 * weather model's forecast hook wired, so `nws:forecasts` is listed), over an entity index of the
 * test markets. Functions are not data, so they are listed by name, except `urlFor` (called for two
 * sample entities) and `headers` (called with an env whose every variable reads "<NAME>").
 */

/** Fields in a fixed order, so a refactor that only reorders object literals is not a diff. */
const FIELDS = ["id", "kind", "url", "symbols", "interval_s", "tier", "wire_kind", "category_hint", "key_env", "default_enabled", "channel", "selectors", "render", "note"] as const

const SAMPLE_SYMBOLS = ["team:nfl:kc", "person:donald-trump"]

const placeholderEnv = new Proxy({} as Record<string, string>, { get: (_, key) => (typeof key === "string" ? `<${key}>` : undefined) })

export const describeSpec = (spec: SourceSpec) => {
  const out: Record<string, unknown> = {}
  const record = spec as unknown as Record<string, unknown>
  for (const field of FIELDS) if (record[field] !== undefined) out[field] = record[field]
  if (spec.urlFor) out.url_for = Object.fromEntries(SAMPLE_SYMBOLS.map((s) => [s, spec.urlFor!(s)]))
  if (spec.headers) out.headers = spec.headers(placeholderEnv)
  const known = new Set<string>([...FIELDS, "urlFor", "headers"])
  for (const [key, value] of Object.entries(record)) if (!known.has(key) && typeof value !== "function" && value !== undefined) out[key] = value
  const functions = Object.entries(record)
    .filter(([key, value]) => typeof value === "function" && key !== "urlFor" && key !== "headers")
    .map(([key]) => key)
  if (functions.length) out.functions = functions
  return out
}

describe("contracts: wire catalog", () => {
  it("every source entry", () => {
    const index = new EntityIndex()
    index.setMarkets(MARKETS)
    const catalog = buildCatalog({ index, forecasts: () => [] })
    matchJson("wire-catalog.json", { count: catalog.length, sources: catalog.map(describeSpec) })
  })
})
