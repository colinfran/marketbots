import { randomUUID } from "node:crypto"
import type { ForecastDoc } from "@mb/prediction-core/db"
import type { Category, ModelName } from "@mb/prediction-core/markets"
import { brier, brierSkill } from "@mb/prediction-core/models"
import type { Settings } from "@mb/prediction-core/settings"
import type { Collections } from "../db/mongo"

/**
 * The forecast ledger (docs/plans/PREDICTION.md §4.8): every probability the bot acts on (each
 * model run behind an entry, every agent decision) is stored with the market's Yes price at that
 * moment. When the market resolves, each gets its Brier score next to the market's. The skill
 * gate reads it: a model whose last `core.skill_window` resolved forecasts on a category score
 * worse than the market stops opening positions on that category until it scores better again
 * (per category since 2026-12-09: the volatility model's crypto and index markets are judged apart).
 */

export type ForecastInput = {
  symbol: string
  event_ticker: string
  category: Category
  source: ModelName
  decision_id: string | null
  /** The source's probability that the market resolves Yes. */
  p_yes: number
  /** The market's Yes midpoint then. */
  market_p_yes: number | null
  close_time: Date
}

export const recordForecast = async (col: Pick<Collections, "forecasts">, f: ForecastInput, now = new Date()): Promise<ForecastDoc> => {
  const doc: ForecastDoc = {
    _id: randomUUID(),
    ...f,
    p_yes: Math.min(1, Math.max(0, f.p_yes)),
    created_at: now,
    result: null,
    brier: null,
    market_brier: null,
    resolved_at: null,
  }
  await col.forecasts.insertOne(doc)
  return doc
}

/** Scores every open forecast on a market once it resolves; a void market scores none. Returns how many were resolved. */
export const resolveForecasts = async (col: Pick<Collections, "forecasts">, symbol: string, result: "yes" | "no" | "void", at = new Date()): Promise<number> => {
  const open = await col.forecasts.find({ symbol, result: null }).toArray()
  if (!open.length) return 0
  const yes = result === "yes"
  await col.forecasts.bulkWrite(
    open.map((f) => ({
      updateOne: {
        filter: { _id: f._id },
        update: {
          $set: {
            result,
            brier: result === "void" ? null : Math.round(brier(f.p_yes, yes) * 1e6) / 1e6,
            market_brier: result === "void" || f.market_p_yes === null ? null : Math.round(brier(f.market_p_yes, yes) * 1e6) / 1e6,
            resolved_at: at,
          },
        },
      },
    })),
    { ordered: false },
  )
  return open.length
}

export type Skill = { source: ModelName; n: number; skill: number | null; brier: number | null; market_brier: number | null }

/** A source's skill over its last `window` scored forecasts (on one category, when given): 1 − Σ its Brier / Σ the market's (> 0 beats the market). */
export const sourceSkill = async (col: Pick<Collections, "forecasts">, source: ModelName, window: number, category?: Category): Promise<Skill> => {
  const rows = await col.forecasts
    .find({ source, ...(category ? { category } : {}), brier: { $ne: null }, market_brier: { $ne: null } }, { projection: { brier: 1, market_brier: 1 } })
    .sort({ resolved_at: -1 })
    .limit(window)
    .toArray()
  const scored = rows.map((r) => ({ bot: r.brier!, market: r.market_brier! }))
  const mean = (xs: number[]) => (xs.length ? Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 1e4) / 1e4 : null)
  const skill = brierSkill(scored)
  return { source, n: scored.length, skill: skill === null ? null : Math.round(skill * 1e4) / 1e4, brier: mean(scored.map((r) => r.bot)), market_brier: mean(scored.map((r) => r.market)) }
}

/** The skill gate: null when the source may open positions, else why not. */
export const skillGate = (s: Settings["core"], skill: Skill): string | null => {
  if (!s.skill_gate) return null
  if (skill.n < s.skill_min_forecasts) return null
  if (skill.skill !== null && skill.skill < 0) return `its last ${skill.n} resolved forecasts scored worse than the market (Brier ${skill.brier} vs ${skill.market_brier}, skill ${skill.skill})`
  return null
}
