import type { EventOutcome } from "@mb/prediction-core/alpaca"

/** The bot's wording for prices, money and probabilities in decisions, events and alerts. */

/** 0.46 → "46¢"; 0.465 → "46.5¢". */
export const cents = (p: number | null | undefined) => (p === null || p === undefined || !Number.isFinite(p) ? "?" : `${Math.round(p * 1000) / 10}¢`)

/** 1234.5 → "$1,234.50"; −3 → "−$3.00". */
export const money = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** 0.583 → "58%". */
export const pct = (p: number | null | undefined) => (p === null || p === undefined || !Number.isFinite(p) ? "?" : `${Math.round(p * 100)}%`)

/** "Yes" / "No". */
export const side = (o: EventOutcome) => (o === "yes" ? "Yes" : "No")

/** An edge in cents: 0.043 → "+4.3¢". */
export const edgeCents = (e: number | null | undefined) => (e === null || e === undefined || !Number.isFinite(e) ? "?" : `${e >= 0 ? "+" : "−"}${Math.round(Math.abs(e) * 1000) / 10}¢`)
