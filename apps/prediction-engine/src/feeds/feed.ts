import type { RequestOptions } from "@mb/engine-kit/util/http"
import type { FeedHealth } from "@mb/prediction-core/db"

/**
 * What every model input feed shares: the request function it is handed (the engine's
 * `requestText`, or a fake in tests), its health, and a small per-key schedule with backoff.
 */

export type Fetch = (url: string, opts?: RequestOptions) => Promise<{ status: number; text: string; headers: Headers }>

const MAX_ERROR = 200

/** A feed's health: ok after a success, degraded after one or two failures in a row, down after three. */
export class FeedStatus {
  private lastOkAt: Date | null = null
  private lastError: string | null = null
  private failures = 0
  private disabledReason: string | null = null
  private detailText: string | null = null

  ok(at: Date, detail?: string | null) {
    this.lastOkAt = at
    this.failures = 0
    this.disabledReason = null
    if (detail !== undefined) this.detailText = detail
  }

  fail(error: unknown) {
    this.failures++
    this.lastError = errorText(error)
  }

  /** Off on purpose (switched off in settings, or a missing key). */
  disable(reason: string) {
    this.disabledReason = reason
  }

  enable() {
    this.disabledReason = null
  }

  detail(text: string | null) {
    this.detailText = text
  }

  get consecutiveFailures() {
    return this.failures
  }

  health(): FeedHealth {
    const state: FeedHealth["state"] = this.disabledReason
      ? "disabled"
      : this.failures >= 3
        ? "down"
        : this.failures > 0
          ? "degraded"
          : this.lastOkAt
            ? "ok"
            : "unknown"
    return { state, last_ok_at: this.lastOkAt, last_error: this.lastError, detail: this.disabledReason ?? this.detailText }
  }
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR)

/**
 * When each keyed job is next due: `due(key, now)` after `every` ms since its last success, sooner
 * never; a failure pushes it back exponentially (1, 2, 4… minutes, at most `maxBackoffMs`).
 */
export class Schedule {
  private readonly next = new Map<string, number>()
  private readonly fails = new Map<string, number>()
  private readonly running = new Set<string>()

  constructor(private readonly maxBackoffMs = 30 * 60_000) {}

  due(key: string, now: number) {
    return !this.running.has(key) && (this.next.get(key) ?? 0) <= now
  }

  /** How overdue a key is (for picking the most overdue first). */
  overdue(key: string, now: number) {
    return now - (this.next.get(key) ?? 0)
  }

  async run<T>(key: string, now: number, every: number, job: () => Promise<T>): Promise<T | null> {
    this.running.add(key)
    try {
      const out = await job()
      this.fails.delete(key)
      this.next.set(key, now + every)
      return out
    } catch (error) {
      const n = (this.fails.get(key) ?? 0) + 1
      this.fails.set(key, n)
      this.next.set(key, now + Math.min(this.maxBackoffMs, 60_000 * 2 ** (n - 1)))
      throw error
    } finally {
      this.running.delete(key)
    }
  }

  /** Makes a key due now (e.g. a refresh asked for before a game). */
  wake(key: string) {
    this.next.set(key, 0)
  }

  forget(key: string) {
    this.next.delete(key)
    this.fails.delete(key)
  }
}

/** Parses a JSON body, with a short error naming the feed when it isn't JSON. */
export const parseJson = <T>(text: string, what: string): T => {
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`${what}: not JSON (${text.slice(0, 60).replace(/\s+/g, " ")})`)
  }
}

export const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x)

/** A number from a JSON number or numeric string; null otherwise. */
export const num = (x: unknown): number | null => {
  if (typeof x === "number") return Number.isFinite(x) ? x : null
  if (typeof x === "string" && x.trim() !== "") {
    const n = Number(x.trim().replace(/^\+/, ""))
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** "YYYY-MM-DD" → "YYYYMMDD". */
export const compactDay = (day: string) => day.replaceAll("-", "")
