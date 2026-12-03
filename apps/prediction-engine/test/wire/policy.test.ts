import { silentLogger } from "@mb/engine-kit/log"
import { DEFAULT_SETTINGS, type Settings } from "@mb/prediction-core/settings"
import type { EventFocus, WireItemDoc } from "@mb/prediction-core/wire"
import { describe, expect, it, vi } from "vitest"
import { ENTRY_CATEGORIES, policySettings, predictionRules, RULE_PRIORITY, WirePolicy } from "../../src/wire/policy"
import { useTestDb } from "../helpers/db"

const NOW = new Date("2026-12-03T18:00:00Z")

const item = (overrides: Partial<WireItemDoc> = {}): WireItemDoc => {
  const id = `i-${Math.random().toString(36).slice(2, 10)}`
  return {
    _id: id,
    cluster_id: id,
    source: "espn:nfl",
    tier: 2,
    kind: "news",
    category: "general",
    title: "Something",
    summary: null,
    url: "https://espn.com/x",
    domain: "espn.com",
    symbols: ["team:nfl:kc"],
    published_at: new Date(NOW.getTime() - 60_000),
    first_seen_at: new Date(NOW.getTime() - 30_000),
    polarity: 0,
    severity: 60,
    severity_parts: {},
    confirmations: [],
    price_at_seen: {},
    meta: {},
    notable: false,
    notable_reasons: [],
    expires_at: new Date(NOW.getTime() + 30 * 86_400_000),
    ...overrides,
  }
}

const rules = (i: WireItemDoc, held: string[] = ["team:nfl:kc"], settings: Settings = DEFAULT_SETTINGS) =>
  predictionRules(i, { held: new Set(held), universe: new Set(["team:nfl:kc", "team:nfl:lar", "person:jensen-huang"]), settings: policySettings(settings), now: NOW, hasRecentNews: async () => false })

describe("prediction trigger rules", () => {
  it("reviews a held market's entity: P0 for injuries, rulings and results at review severity", async () => {
    expect(await rules(item({ category: "injury", severity: 80 }))).toEqual([{ rule: "held_event", action: "review", symbols: ["team:nfl:kc"], entry: false, alert: false }])
    expect(await rules(item({ category: "game_result", severity: 90 }))).toEqual([{ rule: "held_event", action: "review", symbols: ["team:nfl:kc"], entry: false, alert: true }])
    expect(RULE_PRIORITY.held_event).toBe("p0")
  })

  it("reviews other news about a held entity at P1, and ignores uncategorized chatter below review severity", async () => {
    expect(await rules(item({ category: "trade_signing", severity: 50 }))).toEqual([{ rule: "held_news", action: "review", symbols: ["team:nfl:kc"], entry: false }])
    expect(await rules(item({ category: "general", severity: 60 }))).toEqual([{ rule: "held_news", action: "review", symbols: ["team:nfl:kc"], entry: false }])
    expect(await rules(item({ category: "general", severity: 40 }))).toEqual([])
    expect(RULE_PRIORITY.held_news).toBe("p1")
  })

  it("wakes the agent when a held team's game starts", async () => {
    expect(await rules(item({ category: "general", severity: 40, meta: { game_state: "in" } }))).toEqual([{ rule: "held_game_start", action: "review", symbols: ["team:nfl:kc"], entry: false }])
    // A game starting is no entry idea.
    expect(await rules(item({ category: "general", severity: 90, symbols: ["team:nfl:lar"], meta: { game_state: "in" } }), [])).toEqual([])
  })

  it("turns loud news about one to three entities not held into an entry idea, in entry categories only", async () => {
    expect(await rules(item({ category: "injury", severity: 80, symbols: ["team:nfl:lar"] }))).toEqual([{ rule: "entry_event", action: "evaluate", symbols: ["team:nfl:lar"], entry: true }])
    expect(await rules(item({ category: "injury", severity: 60, symbols: ["team:nfl:lar"] }))).toEqual([])
    expect(await rules(item({ category: "game_result", severity: 90, symbols: ["team:nfl:lar"] }))).toEqual([])
    expect(await rules(item({ category: "poll", severity: 80, symbols: ["a", "b", "c", "d"] }))).toEqual([])
    // Held and not held at once: a review for the held one, an entry idea for the other.
    expect((await rules(item({ category: "injury", severity: 80, symbols: ["team:nfl:kc", "team:nfl:lar"] }))).map((c) => c.rule)).toEqual(["held_event", "entry_event"])
    expect(ENTRY_CATEGORIES.has("entertainment")).toBe(true)
  })

  it("reviews the whole book on a critical market-wide item, only while holding something", async () => {
    expect(await rules(item({ category: "macro_release", severity: 90, symbols: [] }))).toEqual([{ rule: "market_news", action: "market_review", symbols: [], entry: false }])
    expect(await rules(item({ category: "macro_release", severity: 90, symbols: [] }), [])).toEqual([])
    expect(await rules(item({ category: "macro_release", severity: 80, symbols: [] }))).toEqual([])
  })

  it("never triggers on odds swings, attention or calendar entries", async () => {
    expect(await rules(item({ category: "odds_swing", severity: 100, symbols: [] }))).toEqual([])
    expect(await rules(item({ category: "sentiment_spike", severity: 90 }))).toEqual([])
    expect(await rules(item({ category: "launch", kind: "calendar", severity: 90 }))).toEqual([])
  })

  it("reviews a price shock on a held entity, and alerts on Alpaca's outages while holding", async () => {
    expect(await rules(item({ kind: "anomaly", category: "general", severity: 70 }))).toEqual([{ rule: "held_shock", action: "review", symbols: ["team:nfl:kc"], entry: false }])
    expect(await rules(item({ kind: "anomaly", category: "general", severity: 70, symbols: ["x"] }))).toEqual([])
    expect(await rules(item({ source: "status:alpaca", kind: "venue", category: "venue_outage", severity: 70, symbols: [] }))).toEqual([{ rule: "venue_outage", action: "alert_only", symbols: [], entry: false, alert: true }])
    expect(await rules(item({ source: "status:alpaca", kind: "venue", category: "venue_outage", severity: 70, symbols: [] }), [])).toEqual([])
  })
})

describe("prediction WirePolicy", () => {
  const db = useTestDb()

  const setup = (observe = vi.fn()) => {
    const request = vi.fn<(f: EventFocus) => "fired" | "queued" | "agent">(() => "agent")
    const alert = vi.fn(async () => undefined)
    const policy = new WirePolicy({
      col: db.col,
      bus: { emit: vi.fn() },
      log: silentLogger,
      settings: () => DEFAULT_SETTINGS,
      engine: () => ({ running: true, killSwitch: false }),
      held: () => ["team:nfl:kc"],
      universe: () => ["team:nfl:kc", "team:nfl:lar"],
      request,
      markNotable: async () => undefined,
      alert,
      observe,
      now: () => NOW,
    })
    return { policy, request, alert, observe }
  }

  it("hands a held team's injury to the agent and records the trigger, with no emergency action", async () => {
    const { policy, request, observe } = setup()
    const i = item({ category: "injury", severity: 85, title: "Mahomes ruled out for Thursday" })
    await policy.onItem({ item: i, backfill: false, confirmation: false })
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ title: "Mahomes ruled out for Thursday" }), expect.objectContaining({ rule: "held_event", symbols: ["team:nfl:kc"] }))
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ symbol: "team:nfl:kc", rule: "held_event", action: "review" }))
    const triggers = await db.col.wireTriggers.find({}).toArray()
    expect(triggers.map((t) => [t.rule, t.status, t.reason])).toEqual([["held_event", "fired", "handed to the agent"]])
  })

  it("holds back an unconfirmed entry idea, as the shared gates do", async () => {
    const { policy, request, observe } = setup()
    await policy.onItem({ item: item({ tier: 2, category: "injury", severity: 85, symbols: ["team:nfl:lar"] }), backfill: false, confirmation: false })
    expect(observe).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
    expect((await db.col.wireTriggers.findOne({}))?.reason).toMatch(/^unconfirmed/)
  })

  it("explains what it would do with an item (wire.replay)", async () => {
    const { policy } = setup()
    expect(await policy.replay(item({ category: "general", severity: 20 }))).toMatch(/^no rule applies/)
    expect(await policy.replay(item({ category: "injury", severity: 85 }))).toBe("held_event → review on team:nfl:kc: would fire")
  })
})
