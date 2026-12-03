import { DEFAULT_SETTINGS } from "@mb/prediction-core/settings"
import { selectChoices } from "@mb/ui/lib/settings-fields"
import { describe, expect, it } from "vitest"
import { SETTINGS_SECTIONS } from "@/app/admin/settings-sections"

const at = (path: string) => path.split(".").reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], DEFAULT_SETTINGS)

/** Every setting's path: the leaves of the defaults, a list counting as one value. */
const leaves = (value: unknown, prefix = ""): string[] =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => leaves(v, prefix ? `${prefix}.${k}` : k))
    : [prefix]

const paths = SETTINGS_SECTIONS.flatMap((s) => s.fields.map((f) => f.path))

describe("Admin settings sections", () => {
  it("name only settings that exist, each once, and offer every select's current value", () => {
    expect(paths.filter((p) => at(p) === undefined)).toEqual([])
    expect(new Set(paths).size).toBe(paths.length)
    for (const f of SETTINGS_SECTIONS.flatMap((s) => s.fields).filter((x) => x.kind === "select" && x.none === undefined)) {
      expect(selectChoices(f, at(f.path)).map((c) => c.value), f.path).toContain(String(at(f.path)))
    }
  })

  it("cover every setting", () => {
    expect(leaves(DEFAULT_SETTINGS).filter((p) => !paths.includes(p))).toEqual([])
  })

  it("edit lists as lists and switches as switches", () => {
    const fields = SETTINGS_SECTIONS.flatMap((s) => s.fields)
    for (const f of fields) {
      const v = at(f.path)
      if (Array.isArray(v)) expect(["idlist", "list", "lines"], f.path).toContain(f.kind)
      if (typeof v === "boolean") expect(f.kind, f.path).toBe("boolean")
      if (typeof v === "number") expect(f.kind, f.path).toBe("number")
    }
  })

  it("include the prediction sections and the agent's level, envelope and episode limits", () => {
    expect(paths).toEqual(
      expect.arrayContaining([
        "risk.kelly_fraction",
        "edge.core_min",
        "core.skill_gate",
        "models.sports.leagues",
        "models.weather.min_kernel_sd",
        "models.levels.crypto_vol_floor_pct",
        "universe.categories",
        "schedule.digest_hours",
        "wire.mode",
        "agent.level",
        "agent.envelope.entries_per_day",
        "agent.limits.p0.steps",
        "agent.limits.p3.thinking_tokens",
      ]),
    )
  })
})
