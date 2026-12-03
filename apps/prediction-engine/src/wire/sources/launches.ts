import type { RawItem, SourceSpec } from "../types"

/**
 * Launch Library 2 (The Space Devs, keyless, 15 requests an hour): the next launches and the ones
 * just flown. One item per launch and status: a scheduled launch within two days is a calendar
 * entry (quiet, for the dossier); a success, failure or scrub is news (`launch`), so SpaceX's
 * launch-count markets and the Starship ones hear about it.
 */

const LL2 = "https://ll.thespacedevs.com/2.2.0/launch/upcoming/?limit=20&mode=list"

type Launch = {
  id: string
  name: string
  status?: { abbrev?: string; name?: string }
  last_updated?: string
  net?: string
  lsp_name?: string
  mission?: string | null
  location?: string
}

const SCHEDULED = new Set(["Go", "TBC", "TBD"])
const DONE = new Set(["Success", "Failure", "Partial Failure"])
const SOON_MS = 2 * 86_400_000

export const launchItems = (body: unknown, now: Date): RawItem[] =>
  ((body as { results?: Launch[] }).results ?? []).flatMap((l): RawItem[] => {
    const status = l.status?.abbrev ?? "TBD"
    const net = l.net ? new Date(l.net) : null
    const updated = l.last_updated ? new Date(l.last_updated) : null
    const who = l.lsp_name ? `${l.lsp_name} ` : ""
    const base = { sourceId: `ll2:${l.id}:${status}`, url: `https://ll.thespacedevs.com/2.2.0/launch/${l.id}/`, meta: { provider: l.lsp_name ?? null, status, net: l.net ?? null, location: l.location ?? null } }
    if (DONE.has(status) || status === "Hold") {
      return [{ ...base, title: `${who}launch ${l.status?.name?.toLowerCase() ?? status}: ${l.name}`, publishedAt: updated && Number.isFinite(updated.getTime()) ? updated : null, category: "launch", polarity: status === "Success" ? 1 : -1 }]
    }
    if (SCHEDULED.has(status) && net && net.getTime() > now.getTime() && net.getTime() - now.getTime() <= SOON_MS) {
      return [{ ...base, title: `Scheduled: ${who}launch ${l.name} at ${l.net}`, publishedAt: null, category: "launch", kind: "calendar", baseSeverity: 15 }]
    }
    return []
  })

export const LAUNCH_SOURCE: SourceSpec = {
  id: "ll2:launches",
  kind: "json",
  url: LL2,
  interval_s: 900,
  tier: 2,
  category_hint: "launch",
  default_enabled: true,
  note: "Launch Library 2 (keyless, 15 requests an hour): launches within two days, and results",
  map: (body, ctx) => launchItems(body, ctx.now()),
}
