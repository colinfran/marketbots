import { createRequire } from "node:module"
import { COMMAND_LABEL, commandSchema } from "@mb/prediction-core/commands"
import { COLLECTIONS, INDEXES, MARKET_LIST_FIELDS } from "@mb/prediction-core/db"
import { clientFrameSchema, EPHEMERAL_EVENTS, EVENT_SCHEMA_VERSION, eventEnvelopeSchema, OWNER_ONLY_EVENTS, STREAM_PROTOCOL_VERSION } from "@mb/prediction-core/events"
import { ORDER_PREFIX } from "@mb/prediction-core/fills"
import { CATEGORIES, CATEGORY_LABEL, ENTITY_KINDS, FEE_PER_CONTRACT, MARKET_TICKER_PATTERN, MODEL_LABEL, MODELS, OUTCOMES } from "@mb/prediction-core/markets"
import { CALIBRATION_HORIZONS_H, MARGIN_SD, TOTAL_SD } from "@mb/prediction-core/models"
import { DEFAULT_SETTINGS, MODEL_ID_PATTERN, settingsSchema, SPORTS_LEAGUES } from "@mb/prediction-core/settings"
import { STREAM_TOKEN_TTL_SECONDS } from "@mb/prediction-core/stream-token"
import { MARKET_TZ } from "@mb/prediction-core/time"
import { CATEGORY_BASE, NOTABLE_REASONS, TIER_FACTOR, WIRE_KINDS } from "@mb/prediction-core/wire"
import ts from "typescript"
import { describe, it } from "vitest"
import { z } from "zod"
import { CALIBRATION_SERIES } from "../../src/bot/calibration"
import { matchJson } from "./snapshot"

/**
 * Settings, commands, database layout, event types and the domain constants, as today's code
 * defines them (contracts/prediction/). JSON Schemas come from zod's own converter (zod 4).
 * Refinements (settingsSchema's superRefine: ascending wire thresholds, the price range, the caps'
 * order, the review threshold above the core's edge, the skill gate's window, unique categories and
 * leagues) have no JSON Schema form, so they are not in the schema files; settings-validation.json
 * covers them by recording which settings validate and how.
 */

const jsonSchema = (schema: z.ZodType, io: "input" | "output") => z.toJSONSchema(schema, { io, unrepresentable: "any", target: "draft-2020-12" })

/** The defaults, each refinement broken once, and unknown keys: what the schema accepts or rejects, and how. */
const settingsValidation = () => {
  const S = DEFAULT_SETTINGS
  const cases: Record<string, unknown> = {
    defaults: S,
    "wire.thresholds not ascending": { ...S, wire: { ...S.wire, thresholds: { annotate: 30, review: 80, evaluate: 70, critical: 85 } } },
    "wire.summaries.pause_hours across midnight": { ...S, wire: { ...S.wire, summaries: { ...S.wire.summaries, pause_hours: ["22-6", "12-13"] } } },
    "risk.min_price >= max_price": { ...S, risk: { ...S.risk, min_price: 0.5, max_price: 0.5 } },
    "risk.max_position_pct > max_event_pct": { ...S, risk: { ...S.risk, max_position_pct: 30 } },
    "risk.max_event_pct > max_category_pct": { ...S, risk: { ...S.risk, max_event_pct: 70 } },
    "edge.review_above <= core_min": { ...S, edge: { ...S.edge, core_min: 0.2, review_above: 0.15 } },
    "core.skill_min_forecasts > skill_window": { ...S, core: { ...S.core, skill_min_forecasts: 300 } },
    "duplicate categories": { ...S, universe: { ...S.universe, categories: ["sports", "sports"] } },
    "duplicate leagues": { ...S, models: { ...S.models, sports: { ...S.models.sports, leagues: ["nfl", "nfl"] } } },
    "kelly_fraction above 1": { ...S, risk: { ...S.risk, kelly_fraction: 1.5 } },
    "unknown keys are dropped": { ...S, extra: 1, risk: { ...S.risk, extra: 2 } },
  }
  return Object.fromEntries(
    Object.entries(cases).map(([name, value]) => {
      const r = settingsSchema.safeParse(value)
      return [name, r.success ? { ok: true, equals_input: JSON.stringify(r.data) === JSON.stringify(value) } : { ok: false, issues: r.error.issues.map((i) => ({ path: i.path.join("."), code: i.code, message: i.message })) }]
    }),
  )
}

/** The keys of a type alias (an object type), read with the TypeScript checker from the module that exports it. */
const typeKeys = (specifier: string, typeName: string) => {
  const file = createRequire(import.meta.url).resolve(specifier)
  const program = ts.createProgram([file], { noEmit: true, noLib: true, types: [], skipLibCheck: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2022 })
  const checker = program.getTypeChecker()
  const source = program.getSourceFile(file)!
  const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(source)!)
  let symbol = exported.find((s) => s.getName() === typeName)
  if (!symbol) throw new Error(`${specifier} exports no ${typeName}`)
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
  const type = checker.getDeclaredTypeOfSymbol(symbol)
  return checker.getPropertiesOfType(type).map((p) => {
    const data = checker.getTypeOfSymbol(p)
    const keys = data.isUnion() ? null : checker.getPropertiesOfType(data).map((k) => `${k.getName()}${k.flags & ts.SymbolFlags.Optional ? "?" : ""}`)
    return { type: p.getName(), data_keys: keys }
  })
}

describe("contracts: settings", () => {
  it("DEFAULT_SETTINGS", () => matchJson("default-settings.json", DEFAULT_SETTINGS))

  it("settings JSON Schema (input and output)", () => {
    matchJson("settings.schema.json", { input: jsonSchema(settingsSchema, "input"), output: jsonSchema(settingsSchema, "output") })
  })

  it("settings refinements", () => matchJson("settings-validation.json", settingsValidation()))
})

describe("contracts: commands", () => {
  it("command JSON Schema and labels", () => {
    matchJson("commands.schema.json", { command: jsonSchema(commandSchema, "input"), labels: COMMAND_LABEL })
  })
})

describe("contracts: database", () => {
  it("collection names, indexes and the markets list's fields", () => {
    matchJson("db.json", { collections: COLLECTIONS, indexes: INDEXES, market_list_fields: MARKET_LIST_FIELDS })
  })
})

describe("contracts: events and stream", () => {
  it("event types, visibility sets and stream schemas", () => {
    matchJson("events.json", {
      event_schema_version: EVENT_SCHEMA_VERSION,
      stream_protocol_version: STREAM_PROTOCOL_VERSION,
      stream_token_ttl_seconds: STREAM_TOKEN_TTL_SECONDS,
      event_types: typeKeys("@mb/prediction-core/events", "EventDataMap"),
      owner_only: OWNER_ONLY_EVENTS,
      ephemeral: EPHEMERAL_EVENTS,
      envelope_schema: jsonSchema(eventEnvelopeSchema, "input"),
      client_frame_schema: jsonSchema(clientFrameSchema, "input"),
    })
  })
})

describe("contracts: domain constants", () => {
  it("categories, models, fees, patterns, leagues, the calibration study and wire categories", () => {
    matchJson("constants.json", {
      market_tz: MARKET_TZ,
      fee_per_contract: FEE_PER_CONTRACT,
      order_prefix: ORDER_PREFIX,
      outcomes: OUTCOMES,
      categories: CATEGORIES,
      category_labels: CATEGORY_LABEL,
      models: MODELS,
      model_labels: MODEL_LABEL,
      entity_kinds: ENTITY_KINDS,
      sports_leagues: SPORTS_LEAGUES,
      margin_sd: MARGIN_SD,
      total_sd: TOTAL_SD,
      calibration_horizons_h: CALIBRATION_HORIZONS_H,
      calibration_series: CALIBRATION_SERIES,
      patterns: { model_id: MODEL_ID_PATTERN, market_ticker: MARKET_TICKER_PATTERN },
      wire_kinds: WIRE_KINDS,
      category_base: CATEGORY_BASE,
      tier_factor: TIER_FACTOR,
      notable_reasons: NOTABLE_REASONS,
    })
  })
})
