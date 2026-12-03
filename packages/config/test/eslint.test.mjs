import { describe, expect, it } from "vitest"
import { boundaries } from "../eslint.mjs"

/** Whether `boundaries(owner)` forbids importing `spec`. */
const forbids = (owner, spec) => {
  const [, { patterns }] = boundaries(owner)["no-restricted-imports"]
  return patterns.some((p) => new RegExp(p.regex).test(spec))
}

describe("boundaries", () => {
  it("keeps every bot out of the other bots' code", () => {
    for (const [owner, others] of [
      ["crypto", ["stock", "prediction"]],
      ["stock", ["crypto", "prediction"]],
      ["prediction", ["crypto", "stock"]],
    ]) {
      expect(forbids(owner, `@mb/${owner}-core/settings`)).toBe(false)
      for (const other of others) expect(forbids(owner, `@mb/${other}-core/settings`)).toBe(true)
    }
  })

  it("lets a bot use the shared packages", () => {
    for (const pkg of ["core", "engine-kit", "wire", "history", "agent", "ui", "web-kit"]) expect(forbids("prediction", `@mb/${pkg}/x`)).toBe(false)
  })

  it("never lets anything import an app, the third bot's included", () => {
    for (const app of ["prediction-engine", "prediction-web", "stock-web", "landing"]) {
      expect(forbids("prediction", `@mb/${app}`)).toBe(true)
      expect(forbids("core", `@mb/${app}/x`)).toBe(true)
    }
  })

  it("keeps the shared packages off every bot's code", () => {
    for (const bot of ["crypto", "stock", "prediction"]) expect(forbids("core", `@mb/${bot}-core/x`)).toBe(true)
    expect(forbids("ui", "@mb/prediction-core/db")).toBe(true)
  })
})
