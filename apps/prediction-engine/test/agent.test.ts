import type { Wake } from "@mb/agent/queue"
import type { EpisodeInfo } from "@mb/agent/runtime"
import type { Observation } from "@mb/core/agent"
import { silentLogger } from "@mb/engine-kit/log"
import type { PredictionAgentAnswer, PredictionDecision } from "@mb/prediction-core/agent"
import type { HeldPosition } from "@mb/prediction-core/db"
import { beforeEach, describe, expect, it } from "vitest"
import { actOnAnswer } from "../src/agent/act"
import { marketDetail, type PredictionAgentDeps } from "../src/agent/book"
import { PredictionObserver, predictionBrief } from "../src/agent/observe"
import { predictionAgentTools } from "../src/agent/tools"
import type { AgentHost } from "../src/engine"
import { makeWorld, type World } from "./helpers/ctx"
import { useTestDb } from "./helpers/db"
import { account, fairValue, OTHER, TICKER } from "./helpers/factories"

const db = useTestDb()
let w: World
let held: HeldPosition[]
let d: PredictionAgentDeps

const KC = "team:nfl:dal"

const heldPos = (over: Partial<HeldPosition> = {}): HeldPosition => ({
  symbol: TICKER,
  outcome: "yes",
  qty: 100,
  avg_price: 0.47,
  cost_usd: 47,
  mark: 0.45,
  value_usd: 45,
  unrealized_usd: -6,
  payout_usd: 100,
  title: "Seattle wins",
  event_ticker: "KXNFLGAME-26DEC07DALSEA",
  category: "sports",
  close_time: new Date(Date.now() + 48 * 3_600_000).toISOString(),
  book: "agent",
  probability: 0.6,
  thesis: "Books 60%.",
  ...over,
})

const host = (): PredictionAgentDeps =>
  ({
    ctx: w.ctx,
    exec: w.exec,
    universe: w.universe,
    quotes: w.quotes,
    models: { explain: () => "DraftKings Seattle -150", health: () => ({}), start() {}, stop() {}, want() {}, price: () => null },
    core: {} as AgentHost["core"],
    kalshi: { candles: async () => [] } as unknown as AgentHost["kalshi"],
    history: null,
    calls: { record: async () => {} } as unknown as AgentHost["calls"],
    research: null,
    llmUrl: null,
    snapshot: () => ({ account: account(), positions: [], at: new Date() }),
    held: () => held,
    entitiesOf: (t: string) => (t === TICKER || t === OTHER ? [KC] : []),
    marketsOf: (e: string) => (e === KC ? [TICKER, OTHER] : []),
    calibration: async () => null,
    pause: { get: () => null, set: async () => {} },
    promotion: { get: () => null, set: async () => {}, peak: async () => {} },
  }) as unknown as PredictionAgentDeps

const decision = (over: Partial<PredictionDecision> = {}): PredictionDecision => ({
  symbol: TICKER,
  outcome: "yes",
  p_yes: 0.6,
  p_no: 0.4,
  max_price: null,
  conviction: 7,
  thesis: "The books have Seattle at 60%; Kalshi lags.",
  evidence: ["DraftKings -150"],
  ...over,
})

/** A tool by name, called with plain arguments (the registry erases their types). */
const call = (tools: Map<string, { run: unknown }>, name: string, args: unknown, tc: unknown) => (tools.get(name)!.run as (a: unknown, t: unknown) => Promise<string>)(args, tc)

const answer = (decisions: PredictionDecision[]): PredictionAgentAnswer => ({ decisions, watches: [], cancel_watches: [], notes: [], reply: "" })

const episode = (observations: Partial<Observation>[] = [], over: Partial<EpisodeInfo> = {}): EpisodeInfo => ({
  id: "ep1",
  wake: { subject: TICKER, priority: 1, salience: 50, observations: observations as Observation[] } as Wake,
  readOnly: false,
  urls: new Set(),
  entriesPaused: null,
  ...over,
})

const known = () => true

beforeEach(async () => {
  w = await makeWorld(db.col)
  await w.market(TICKER, { bid: 0.45, ask: 0.47, title: "Seattle wins", fair: fairValue(0.6) })
  await w.market(OTHER, { bid: 0.51, ask: 0.53, title: "Dallas wins" })
  held = []
  d = host()
})

describe("acting on the agent's answer", () => {
  it("buys through the execution path with its probability, as the agent", async () => {
    const actions = await actOnAnswer(d, answer([decision()]), episode(), known)
    expect(actions).toEqual([expect.objectContaining({ symbol: TICKER, action: "buy yes", outcome: "filled" })])
    const dec = await db.col.decisions.findOne({ decider: "agent" })
    expect(dec).toMatchObject({ status: "executed", outcome: "yes", probability: 0.6, agent_episode_id: "ep1", trigger_kind: "agent" })
    expect(w.broker!.submitted[0]).toMatchObject({ event_outcome: "yes", side: "buy", time_in_force: "day" })
    expect(w.broker!.submitted[0]!.client_order_id).toMatch(/^pmb-agent-/)
  })

  it("refuses a buy whose probability doesn't beat the price by the agent's minimum edge", async () => {
    const [a] = await actOnAnswer(d, answer([decision({ p_yes: 0.5, p_no: 0.5 })]), episode(), known)
    expect(a).toMatchObject({ outcome: "rejected" })
    expect(w.broker!.submitted).toHaveLength(0)
  })

  it("takes p_no for a No buy, and refuses a buy whose probabilities make the other side cheap", async () => {
    // 2026-12-03: "the model prices 97.8% Yes; buy Yes" answered as a No buy. Yes at 45/47¢, No at 55¢.
    const [swapped] = await actOnAnswer(d, answer([decision({ outcome: "no", p_yes: 0.6, p_no: 0.4 })]), episode(), known)
    expect(swapped).toMatchObject({ action: "buy no", outcome: "rejected" })
    expect(swapped!.detail).toMatch(/40% for No leaves 60% for Yes, which sells at 47¢: by this probability Yes is the cheap side, so the sides look swapped/)
    expect(w.broker!.submitted).toHaveLength(0)
    expect(await db.col.decisions.findOne({ decider: "agent" })).toMatchObject({ status: "rejected", checks: expect.arrayContaining([expect.objectContaining({ name: "side", ok: false })]) })
    // The same view with the right side: No wins with 70%, against 55¢.
    const [bought] = await actOnAnswer(d, answer([decision({ outcome: "no", p_yes: 0.3, p_no: 0.7 })]), episode(), known)
    expect(bought).toMatchObject({ action: "buy no", outcome: "filled" })
    expect(await db.col.decisions.findOne({ decider: "agent", status: "executed" })).toMatchObject({ outcome: "no", probability: 0.7 })
    expect(w.broker!.submitted[0]).toMatchObject({ event_outcome: "no", side: "buy" })
    expect((await db.col.forecasts.findOne({ source: "agent" }))!.p_yes).toBeCloseTo(0.3)
  })

  it("tells the agent what No means, never Kalshi's No label (it repeats the Yes one)", async () => {
    const m = (await db.col.markets.findOne({ _id: TICKER }))!
    const text = await marketDetail(d, { ...m, yes_sub_title: "$51,900 or above", no_sub_title: "$51,900 or above" })
    expect(text).toContain("Yes = $51,900 or above; No = anything else (No wins exactly when Yes doesn't)")
    expect(text).not.toContain("No = $51,900")
  })

  it("blocks buys while a breaker pauses entries, or the envelope refuses them", async () => {
    const [paused] = await actOnAnswer(d, answer([decision()]), episode([], { entriesPaused: "a 20% drawdown" }), known)
    expect(paused).toMatchObject({ outcome: "blocked", detail: "a 20% drawdown" })
    w.settings.current.agent.envelope.entries_per_hour = 0
    const [env] = await actOnAnswer(d, answer([decision()]), episode(), known)
    expect(env!.outcome).toBe("blocked")
    expect(env!.detail).toMatch(/^envelope/)
  })

  it("acts on nothing when the owner only asked", async () => {
    const [a] = await actOnAnswer(d, answer([decision()]), episode([], { readOnly: true }), known)
    expect(a!.outcome).toBe("read_only")
    expect(w.broker!.submitted).toHaveLength(0)
  })

  it("never sells: a decision on a held position, even an edge-core one news about it woke the agent for, is dropped and the position stays", async () => {
    const core = await w.exec.enter({ symbol: TICKER, outcome: "yes", probability: 0.6, decider: "core", model: "sports", thesis: "Books 60%." })
    expect(core.status).toBe("executed")
    held = [heldPos({ book: "core", qty: core.qty! })]
    const sent = w.broker!.submitted.length
    const turned = decision({ outcome: "no", p_yes: 0.3, p_no: 0.7, thesis: "The quarterback is out." })
    const [a] = await actOnAnswer(d, answer([turned]), episode([{ id: "news:abc:held_event:team:nfl:dal", kind: "news", subject: KC }]), known)
    expect(a).toMatchObject({ outcome: "rejected", detail: `${TICKER}: already holds yes, which waits for its settlement; the bot never adds, sells or flips` })
    expect(w.broker!.submitted.length).toBe(sent)
    expect(w.broker!.holdings.get(TICKER)).toMatchObject({ qty: core.qty })
    expect(await db.col.decisions.countDocuments({ decider: "agent" })).toBe(0)
  })

  it("drops a buy of either side of a market it holds, and buys another market of the event", async () => {
    held = [heldPos()]
    const actions = await actOnAnswer(d, answer([decision({ outcome: "no", p_yes: 0.3, p_no: 0.7 }), decision(), decision({ symbol: OTHER, p_yes: 0.62, p_no: 0.38 })]), episode(), known)
    expect(actions.map((a) => [a.symbol, a.outcome])).toEqual([
      [TICKER, "rejected"],
      [TICKER, "rejected"],
      [OTHER, "filled"],
    ])
    expect(w.broker!.submitted.map((o) => o.symbol)).toEqual([OTHER])
  })
})

describe("what wakes the agent", () => {
  it("wakes on nothing about a held position: not its price, its game's start or its close", async () => {
    await w.market(OTHER, { bid: 0.51, ask: 0.53, title: "Dallas wins", category: "sports", occurs_at: new Date(Date.now() + 10 * 60_000) })
    held = [heldPos({ close_time: new Date(Date.now() + 3_600_000).toISOString() }), heldPos({ symbol: OTHER, title: "Dallas wins" })]
    const seen: Observation[] = []
    const o = new PredictionObserver(d, (x) => seen.push(x), () => Date.now())
    await o.tick(new Date())
    await o.tick(new Date(Date.now() + 61_000))
    expect(seen).toEqual([])
    expect("onMoves" in o).toBe(false)
  })

  it("hands it the core's large edges as P1 entry ideas", () => {
    const seen: Observation[] = []
    const o = new PredictionObserver(d, (x) => seen.push(x))
    o.onReview({ ticker: TICKER, title: "Seattle wins", model: "sports", p_yes: 0.8, confidence: 0.7, outcome: "yes", price: 0.47, edge: 0.31, reason: "an edge over 15¢", fair: fairValue(0.8), at: new Date() })
    expect(seen[0]).toMatchObject({ subject: TICKER, kind: "setup", priority: 1 })
  })

  it("asks the quiet-time review for new trades, not for sales", async () => {
    const seen: Observation[] = []
    const o = new PredictionObserver(d, (x) => seen.push(x))
    await o.tick(new Date(Date.now() + (w.settings.current.agent.sweep_minutes + 1) * 60_000))
    expect(seen).toEqual([expect.objectContaining({ kind: "sweep", priority: 2 })])
    expect(seen[0]!.summary).not.toMatch(/sell|protect/i)
  })
})

describe("the brief and the tools", () => {
  const wake = (subject: string): Wake => ({ subject, priority: 1, salience: 50, observations: [] })

  it("shows an entity's markets, held first, and a market in full", async () => {
    held = [heldPos({ symbol: OTHER })]
    const entity = await predictionBrief(d, wake(KC))
    expect(entity.text).toContain("YOUR BOOK")
    expect(entity.text).toContain(`SUBJECT ${KC}`)
    expect(entity.text.indexOf(OTHER)).toBeLessThan(entity.text.lastIndexOf(TICKER))
    expect(entity.text).toContain("held until it settles")
    expect(entity.text).toContain(
      "- Every position is held until its market settles, unless its market all but rules it out: once its side is bid at 15¢ or less and at 50% of its cost or less for 3 min, the engine sells it for what's left and never buys that market again. A market held takes no new buy.",
    )
    expect(entity.text).not.toMatch(/exits:|take-profit|Sales still go through|after an exit/)
    const market = await predictionBrief(d, wake(TICKER))
    expect(market.text).toContain(`SUBJECT ${TICKER}`)
    expect(market.text).toContain("Model (Sportsbook consensus): 60% Yes")
  })

  it("finds markets by words, and reads news through a market's entities", async () => {
    const tools = new Map(predictionAgentTools(d).map((t) => [t.name, t]))
    const tc = { episodeId: "ep1", urls: new Set<string>(), signal: new AbortController().signal, deadline: Date.now() + 60_000 } as never
    const found = await call(tools, "find_markets", { query: "seattle", category: null, closes_within_hours: null }, tc)
    expect(found).toContain(TICKER)
    expect(await call(tools, "find_markets", { query: "lakers", category: null, closes_within_hours: null }, tc)).toMatch(/^no market matches/)
    await db.col.wireItems.insertOne({
      _id: "a".repeat(40),
      symbols: [KC],
      title: "Dallas quarterback ruled out for Sunday",
      severity: 80,
      first_seen_at: new Date(),
      category: "injury",
      source: "rotowire",
      tier: 2,
      url: "https://example.com/qb",
      price_at_seen: {},
      confirmations: [],
    } as never)
    const news = await call(tools, "news", { subject: TICKER, hours: 6 }, tc)
    expect(news).toContain("ruled out")
    const none = await call(tools, "news", { subject: "person:nobody", hours: 6 }, tc)
    expect(none).toMatch(/^no items/)
  })

  it("describes what the model knows", async () => {
    const tools = new Map(predictionAgentTools(d).map((t) => [t.name, t]))
    const text = await call(tools, "model", { ticker: TICKER }, {} as never)
    expect(text).toContain("DraftKings Seattle -150")
    expect(text).toContain("fair value 60% Yes")
  })
})

void silentLogger
