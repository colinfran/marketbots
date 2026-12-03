import type { SourceContext } from "../types"

/**
 * Small helpers the prediction sources share: the shared ones (@mb/wire/sources/common: which
 * symbols a source covers, number formats, the browser User-Agent), and which tracked entities are
 * of one kind.
 */

export { num, settleAll, signed, tracked, watched } from "@mb/wire/sources/common"

/** Entities the wire tracks (universe, held, watched) with a key prefix, e.g. "city:" or "team:nfl:". */
export const trackedWith = (ctx: Pick<SourceContext, "symbols">, prefix: string): string[] => {
  const s = ctx.symbols()
  return [...new Set([...s.held, ...s.focus, ...s.universe])].filter((e) => e.startsWith(prefix))
}

/** American odds ("+102", "-120") → the implied probability, before removing the book's margin. */
export const impliedProbability = (american: string | number | null | undefined): number | null => {
  const n = typeof american === "number" ? american : Number(String(american ?? "").replace(/^\+/, ""))
  if (!Number.isFinite(n) || n === 0 || Math.abs(n) < 100) return null
  return n > 0 ? 100 / (n + 100) : -n / (-n + 100)
}
