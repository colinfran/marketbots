/**
 * The homepage's animated topology, as data: the runtime chart in the README (its nodes, edges and
 * the Docker stack), laid out twice, wide and tall, and what each bot runs through it: an episode
 * of its agent, woken by code when something matters, that looks things up, decides and trades the
 * paper account. Pure geometry and timing, no React or DOM: components/topology.tsx draws it.
 *
 * Both layouts put the bots around what they share: the Browser above the stack, and inside it the
 * dashboards and their database at the top and the shared services down the middle, the outside
 * world below. Stock and crypto mirror each other on either side of the shared column; the
 * prediction engine has a place of its own (below the column when wide, between the other two
 * engines and the column when tall) and hand-routed edges. Three engines that each reach the same
 * shared services can't all be drawn without crossings, so the prediction engine's edges jump the
 * stock engine's where they cross (hops), as search's edge to the internet jumps crypto's scraper edge.
 *
 * One departure from the chart: news sources, which it lists with the paper accounts, get a node of
 * their own under the search engines and article pages. They are where the bots read, not where
 * they trade, so each engine has its own line to them.
 */

export type Bot = "crypto" | "stock" | "prediction"
export const BOTS = ["stock", "crypto", "prediction"] as const satisfies readonly Bot[]

export type NodeId = "browser" | "dashboards" | "db" | "services" | "news" | "internet" | Bot | "llm" | "search" | "scraper" | "history"

/** What every engine connects to: `crypto & stock & prediction --> …` in the chart, plus each one's own state in the database. */
type Shared = "db" | "llm" | "history" | "search" | "scraper" | "services" | "news"

export type EdgeId = "browser-dashboards" | "dashboards-db" | `browser-${Bot}` | `${Bot}-${Shared}` | "search-internet" | "scraper-internet"

/** The chart's edges, caller to callee, with its labels. */
export const EDGES: Record<EdgeId, { from: NodeId; to: NodeId; label?: string }> = {
  "browser-dashboards": { from: "browser", to: "dashboards", label: "HTTPS" },
  "dashboards-db": { from: "dashboards", to: "db", label: "Read data, write sign-ins" },
  "browser-stock": { from: "browser", to: "stock", label: "Engine WebSocket stream" },
  "browser-crypto": { from: "browser", to: "crypto", label: "Engine WebSocket stream" },
  "browser-prediction": { from: "browser", to: "prediction", label: "Engine WebSocket stream" },
  "stock-db": { from: "stock", to: "db", label: "Own trading state" },
  "crypto-db": { from: "crypto", to: "db", label: "Own trading state" },
  "prediction-db": { from: "prediction", to: "db", label: "Own trading state" },
  "stock-llm": { from: "stock", to: "llm" },
  "crypto-llm": { from: "crypto", to: "llm" },
  "prediction-llm": { from: "prediction", to: "llm" },
  "stock-history": { from: "stock", to: "history" },
  "crypto-history": { from: "crypto", to: "history" },
  "prediction-history": { from: "prediction", to: "history" },
  "stock-search": { from: "stock", to: "search" },
  "crypto-search": { from: "crypto", to: "search" },
  "prediction-search": { from: "prediction", to: "search" },
  "stock-scraper": { from: "stock", to: "scraper" },
  "crypto-scraper": { from: "crypto", to: "scraper" },
  "prediction-scraper": { from: "prediction", to: "scraper" },
  "stock-services": { from: "stock", to: "services" },
  "crypto-services": { from: "crypto", to: "services" },
  "prediction-services": { from: "prediction", to: "services" },
  "stock-news": { from: "stock", to: "news" },
  "crypto-news": { from: "crypto", to: "news" },
  "prediction-news": { from: "prediction", to: "news" },
  "search-internet": { from: "search", to: "internet" },
  "scraper-internet": { from: "scraper", to: "internet" },
}

// ── Geometry ────────────────────────────────────────────────────────────────────────────────────

export type Pt = { x: number; y: number }
export type Box = { x: number; y: number; w: number; h: number }

export type Route = {
  /** SVG path data. */
  d: string
  len: number
  /** The point `s` along the route, clamped to its ends. */
  at: (s: number) => Pt
  end: Pt
  /** Unit direction of the last leg: where the arrowhead points. */
  dir: Pt
}

type Seg = { len: number; d: string; at: (u: number) => Pt }

const r2 = (n: number) => Math.round(n * 100) / 100
const dist = (a: Pt, b: Pt) => Math.hypot(b.x - a.x, b.y - a.y)
const unit = (a: Pt, b: Pt) => {
  const l = dist(a, b)
  return { x: (b.x - a.x) / l, y: (b.y - a.y) / l }
}

const lineSeg = (a: Pt, b: Pt): Seg => ({
  len: dist(a, b),
  d: `L${r2(b.x)} ${r2(b.y)}`,
  at: (u) => ({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u }),
})

/** An arc around `c` from angle `a0` through `da` (radians; positive is clockwise on screen). */
const arcSeg = (c: Pt, r: number, a0: number, da: number): Seg => {
  const p = (a: number) => ({ x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) })
  const end = p(a0 + da)
  return { len: Math.abs(da) * r, d: `A${r2(r)} ${r2(r)} 0 0 ${da > 0 ? 1 : 0} ${r2(end.x)} ${r2(end.y)}`, at: (u) => p(a0 + da * u) }
}

/** Radius of a hop, the semicircle where one edge jumps over another. */
const HOP = 5

/**
 * An orthogonal route through `pts`, its corners rounded (radius `r`, shrunk to fit short legs).
 * Each of `hops` that lies on a leg becomes a semicircle there, bulging to `side` (-1: left of a
 * downward leg on screen).
 */
export function route(pts: Pt[], { r = 12, hops = [] }: { r?: number; hops?: (Pt & { side?: 1 | -1 })[] } = {}): Route {
  const last = pts.length - 1
  const radius = pts.map((p, i) => (i === 0 || i === last ? 0 : Math.min(r, dist(pts[i - 1], p) / 2, dist(p, pts[i + 1]) / 2)))
  const segs: Seg[] = []
  let cur = pts[0]
  for (let i = 0; i < last; i++) {
    const u = unit(pts[i], pts[i + 1])
    const legEnd = { x: pts[i + 1].x - u.x * radius[i + 1], y: pts[i + 1].y - u.y * radius[i + 1] }
    const along = hops
      .filter((h) => Math.abs((h.x - cur.x) * u.y - (h.y - cur.y) * u.x) < 0.5)
      .map((h) => ({ h, s: (h.x - cur.x) * u.x + (h.y - cur.y) * u.y }))
      .filter(({ s }) => s > HOP && s < dist(cur, legEnd) - HOP)
      .sort((a, b) => a.s - b.s)
    for (const { h } of along) {
      segs.push(lineSeg(cur, { x: h.x - u.x * HOP, y: h.y - u.y * HOP }))
      segs.push(arcSeg(h, HOP, Math.atan2(-u.y, -u.x), (h.side ?? -1) * Math.PI))
      cur = { x: h.x + u.x * HOP, y: h.y + u.y * HOP }
    }
    segs.push(lineSeg(cur, legEnd))
    cur = legEnd
    if (radius[i + 1] > 0) {
      const v = unit(pts[i + 1], pts[i + 2])
      const c = { x: legEnd.x + v.x * radius[i + 1], y: legEnd.y + v.y * radius[i + 1] }
      const turn = Math.sign(u.x * v.y - u.y * v.x)
      segs.push(arcSeg(c, radius[i + 1], Math.atan2(legEnd.y - c.y, legEnd.x - c.x), (turn * Math.PI) / 2))
      cur = { x: pts[i + 1].x + v.x * radius[i + 1], y: pts[i + 1].y + v.y * radius[i + 1] }
    }
  }
  const starts: number[] = []
  let len = 0
  for (const s of segs) {
    starts.push(len)
    len += s.len
  }
  const at = (s: number) => {
    if (s <= 0) return segs[0].at(0)
    if (s >= len) return segs[segs.length - 1].at(1)
    let i = segs.length - 1
    while (starts[i] > s) i--
    return segs[i].at(segs[i].len ? (s - starts[i]) / segs[i].len : 0)
  }
  return { d: `M${r2(pts[0].x)} ${r2(pts[0].y)}${segs.map((s) => s.d).join("")}`, len, at, end: pts[last], dir: unit(pts[last - 1], pts[last]) }
}

// ── Layouts ─────────────────────────────────────────────────────────────────────────────────────

export type Label = { edge: EdgeId; x: number; y: number; anchor: "start" | "middle" | "end"; lines: string[] }

/** A paper account's part of the services node, which it splits: the account its engine trades. */
export type Account = "alpaca" | "kalshi" | "kraken"

export type Layout = {
  id: "wide" | "tall"
  w: number
  h: number
  /** Font sizes, in layout units: node titles, node details, edge labels. */
  type: { title: number; detail: number; label: number }
  /**
   * The Docker stack, and where its name sits: on its top edge, which the name breaks like a
   * fieldset's legend (`border`, one line, centered on `x`), or just inside it (from `x`, on two
   * lines when `wrap`).
   */
  server: Box
  legend: Pt & { border: boolean; anchor: "start" | "middle" | "end"; wrap: boolean }
  nodes: Record<NodeId, Box>
  /** The services node's segments, one per paper account, each where its engine's edge comes in. */
  accounts: Record<Account, Box>
  routes: Record<EdgeId, Route>
  labels: Label[]
}

type Spec = { pts: Pt[]; hops?: (Pt & { side?: 1 | -1 })[] }
type Specs = Record<"browser" | Shared, Spec>

/**
 * A layout from its stock half and its prediction engine: the crypto engine, its edges and their
 * labels mirror stock's across the vertical axis; the prediction engine's are as given.
 */
function layout(
  base: Omit<Layout, "nodes" | "routes" | "labels"> & {
    nodes: Omit<Record<NodeId, Box>, "crypto">
    stock: Specs
    prediction: Specs
    middle: Record<"browser-dashboards" | "dashboards-db" | "search-internet" | "scraper-internet", Spec>
    labels: Label[]
  },
): Layout {
  const { stock, prediction, middle, labels, nodes, ...rest } = base
  const flip = <P extends Pt>(p: P): P => ({ ...p, x: base.w - p.x })
  const id = (bot: Bot, to: keyof Specs) => (to === "browser" ? `browser-${bot}` : `${bot}-${to}`) as EdgeId
  const routes = {} as Record<EdgeId, Route>
  for (const [to, { pts, hops }] of Object.entries(stock) as [keyof Specs, Spec][]) {
    routes[id("stock", to)] = route(pts, { hops })
    routes[id("crypto", to)] = route(pts.map(flip), { hops: hops?.map(flip) })
  }
  for (const [to, { pts, hops }] of Object.entries(prediction) as [keyof Specs, Spec][]) routes[id("prediction", to)] = route(pts, { hops })
  for (const [edge, { pts, hops }] of Object.entries(middle) as [EdgeId, Spec][]) routes[edge] = route(pts, { hops })
  const cryptoLabels = labels
    .filter((l) => l.edge.startsWith("stock-") || l.edge === "browser-stock")
    .map((l): Label => ({ ...flip(l), edge: l.edge.replace("stock", "crypto") as EdgeId, anchor: l.anchor === "start" ? "end" : l.anchor === "end" ? "start" : "middle" }))
  const crypto = { ...nodes.stock, x: base.w - nodes.stock.x - nodes.stock.w }
  return { ...rest, nodes: { ...nodes, crypto }, routes, labels: [...labels, ...cryptoLabels] }
}

/** A box split into `n` equal columns. */
const columns = (b: Box, n: number): Box[] => Array.from({ length: n }, (_, i) => ({ x: b.x + (b.w / n) * i, y: b.y, w: b.w / n, h: b.h }))

/**
 * Desktop: stock and crypto flank the shared column, each fanning out to it along its own spine;
 * the prediction engine sits below the column. Its edges climb a spine of their own, between the
 * stock engine and stock's spine, jumping stock's trunk, and its stream comes down beside them,
 * jumping stock's database edge and trunk. Its paper account is straight below it, between stock's
 * and crypto's, so the search engines sit right of that edge. The stack's name sits on its top edge
 * between the browser's HTTPS edge and crypto's stream, which cross it.
 */
const WIDE_SERVICES: Box = { x: 300, y: 572, w: 360, h: 44 }
const [wideAlpaca, wideKalshi, wideKraken] = columns(WIDE_SERVICES, 3)
const WIDE = layout({
  id: "wide",
  w: 960,
  h: 674,
  type: { title: 11.5, detail: 9.5, label: 9 },
  server: { x: 24, y: 58, w: 912, h: 450 },
  legend: { x: 649, y: 61.5, border: true, anchor: "middle", wrap: false },
  nodes: {
    browser: { x: 420, y: 8, w: 120, h: 30 },
    dashboards: { x: 335, y: 82, w: 290, h: 56 },
    db: { x: 345, y: 156, w: 270, h: 42 },
    stock: { x: 44, y: 281, w: 168, h: 48 },
    llm: { x: 326, y: 220, w: 308, h: 56 },
    history: { x: 326, y: 284, w: 308, h: 42 },
    search: { x: 326, y: 334, w: 308, h: 42 },
    scraper: { x: 326, y: 384, w: 308, h: 30 },
    prediction: { x: 390, y: 442, w: 180, h: 48 },
    internet: { x: 500, y: 526, w: 230, h: 30 },
    services: WIDE_SERVICES,
    news: { x: 300, y: 630, w: 360, h: 36 },
  },
  accounts: { alpaca: wideAlpaca, kalshi: wideKalshi, kraken: wideKraken },
  stock: {
    browser: { pts: [{ x: 420, y: 23 }, { x: 128, y: 23 }, { x: 128, y: 281 }] },
    db: { pts: [{ x: 180, y: 281 }, { x: 180, y: 170 }, { x: 345, y: 170 }] },
    llm: { pts: [{ x: 212, y: 305 }, { x: 296, y: 305 }, { x: 296, y: 248 }, { x: 326, y: 248 }] },
    history: { pts: [{ x: 212, y: 305 }, { x: 326, y: 305 }] },
    search: { pts: [{ x: 212, y: 305 }, { x: 296, y: 305 }, { x: 296, y: 355 }, { x: 326, y: 355 }] },
    scraper: { pts: [{ x: 212, y: 305 }, { x: 296, y: 305 }, { x: 296, y: 399 }, { x: 326, y: 399 }] },
    services: { pts: [{ x: 142, y: 329 }, { x: 142, y: 594 }, { x: 300, y: 594 }] },
    news: { pts: [{ x: 128, y: 329 }, { x: 128, y: 655 }, { x: 300, y: 655 }] },
  },
  prediction: {
    browser: {
      pts: [{ x: 430, y: 38 }, { x: 430, y: 48 }, { x: 236, y: 48 }, { x: 236, y: 476 }, { x: 390, y: 476 }],
      hops: [{ x: 236, y: 170 }, { x: 236, y: 305 }],
    },
    db: { pts: [{ x: 390, y: 456 }, { x: 262, y: 456 }, { x: 262, y: 188 }, { x: 345, y: 188 }], hops: [{ x: 262, y: 305, side: 1 }] },
    llm: { pts: [{ x: 390, y: 456 }, { x: 262, y: 456 }, { x: 262, y: 232 }, { x: 326, y: 232 }], hops: [{ x: 262, y: 305, side: 1 }] },
    history: { pts: [{ x: 390, y: 456 }, { x: 262, y: 456 }, { x: 262, y: 316 }, { x: 326, y: 316 }], hops: [{ x: 296, y: 316 }] },
    search: { pts: [{ x: 390, y: 456 }, { x: 262, y: 456 }, { x: 262, y: 366 }, { x: 326, y: 366 }], hops: [{ x: 296, y: 366 }] },
    scraper: { pts: [{ x: 480, y: 442 }, { x: 480, y: 414 }] },
    services: { pts: [{ x: 480, y: 490 }, { x: 480, y: 572 }] },
    news: { pts: [{ x: 420, y: 490 }, { x: 420, y: 518 }, { x: 276, y: 518 }, { x: 276, y: 641 }, { x: 300, y: 641 }], hops: [{ x: 276, y: 594 }] },
  },
  middle: {
    "browser-dashboards": { pts: [{ x: 480, y: 38 }, { x: 480, y: 82 }] },
    "dashboards-db": { pts: [{ x: 480, y: 138 }, { x: 480, y: 156 }] },
    "search-internet": { pts: [{ x: 634, y: 366 }, { x: 650, y: 366 }, { x: 650, y: 526 }], hops: [{ x: 650, y: 399, side: 1 }] },
    "scraper-internet": { pts: [{ x: 600, y: 414 }, { x: 600, y: 526 }] },
  },
  labels: [
    { edge: "browser-dashboards", x: 488, y: 76.5, anchor: "start", lines: ["HTTPS"] },
    { edge: "dashboards-db", x: 488, y: 150.5, anchor: "start", lines: ["Read data, write sign-ins"] },
    { edge: "browser-stock", x: 274, y: 16.5, anchor: "middle", lines: ["Engine WebSocket stream"] },
    { edge: "browser-prediction", x: 333, y: 43.5, anchor: "middle", lines: ["Engine WebSocket stream"] },
    { edge: "stock-db", x: 290.5, y: 164.5, anchor: "middle", lines: ["Own trading state"] },
  ],
})

/**
 * Phones: stock and crypto side by side below the dashboards, each running a spine down its own
 * side of the shared column, the browser's streams coming in from the outside edges; the
 * prediction engine below them, between their spines, straight under the database and over the
 * model. Its other edges run down a spine inside stock's, jumping stock's branches, and its stream
 * comes round the dashboards on crypto's side and in between the other two engines, jumping
 * crypto's database edge. Its paper account takes the services node's top row, above stock's and
 * crypto's. The HTTPS edge crosses the stack's top edge in the middle, so its name sits inside, top
 * left, on two lines.
 */
const TALL_SERVICES: Box = { x: 74, y: 764, w: 232, h: 82 }
const TALL = layout({
  id: "tall",
  w: 380,
  h: 856,
  type: { title: 12, detail: 9.5, label: 8.5 },
  server: { x: 12, y: 50, w: 356, h: 598 },
  legend: { x: 24, y: 66, border: false, anchor: "start", wrap: true },
  nodes: {
    browser: { x: 134, y: 8, w: 112, h: 30 },
    dashboards: { x: 100, y: 90, w: 180, h: 66 },
    db: { x: 92, y: 176, w: 196, h: 42 },
    stock: { x: 24, y: 262, w: 146, h: 50 },
    prediction: { x: 110, y: 340, w: 160, h: 50 },
    llm: { x: 74, y: 420, w: 232, h: 70 },
    history: { x: 74, y: 498, w: 232, h: 42 },
    search: { x: 74, y: 548, w: 232, h: 42 },
    scraper: { x: 74, y: 598, w: 232, h: 34 },
    internet: { x: 74, y: 666, w: 232, h: 34 },
    news: { x: 74, y: 714, w: 232, h: 36 },
    services: TALL_SERVICES,
  },
  accounts: {
    kalshi: { ...TALL_SERVICES, h: 36 },
    ...(() => {
      const [alpaca, kraken] = columns({ ...TALL_SERVICES, y: TALL_SERVICES.y + 36, h: TALL_SERVICES.h - 36 }, 2)
      return { alpaca, kraken }
    })(),
  },
  stock: {
    browser: { pts: [{ x: 134, y: 23 }, { x: 6, y: 23 }, { x: 6, y: 287 }, { x: 24, y: 287 }] },
    db: { pts: [{ x: 58, y: 262 }, { x: 58, y: 197 }, { x: 92, y: 197 }] },
    llm: { pts: [{ x: 42, y: 312 }, { x: 42, y: 455 }, { x: 74, y: 455 }] },
    history: { pts: [{ x: 42, y: 312 }, { x: 42, y: 524 }, { x: 74, y: 524 }] },
    search: { pts: [{ x: 42, y: 312 }, { x: 42, y: 574 }, { x: 74, y: 574 }] },
    scraper: { pts: [{ x: 42, y: 312 }, { x: 42, y: 620 }, { x: 74, y: 620 }] },
    news: { pts: [{ x: 35, y: 312 }, { x: 35, y: 739 }, { x: 74, y: 739 }] },
    services: { pts: [{ x: 28, y: 312 }, { x: 28, y: 823 }, { x: 74, y: 823 }] },
  },
  prediction: {
    browser: {
      pts: [{ x: 230, y: 38 }, { x: 230, y: 68 }, { x: 346, y: 68 }, { x: 346, y: 248 }, { x: 198, y: 248 }, { x: 198, y: 340 }],
      hops: [{ x: 322, y: 248 }],
    },
    db: { pts: [{ x: 182, y: 340 }, { x: 182, y: 218 }] },
    llm: { pts: [{ x: 190, y: 390 }, { x: 190, y: 420 }] },
    history: { pts: [{ x: 110, y: 365 }, { x: 58, y: 365 }, { x: 58, y: 511 }, { x: 74, y: 511 }], hops: [{ x: 58, y: 455 }] },
    search: { pts: [{ x: 110, y: 365 }, { x: 58, y: 365 }, { x: 58, y: 561 }, { x: 74, y: 561 }], hops: [{ x: 58, y: 455 }, { x: 58, y: 524 }] },
    scraper: { pts: [{ x: 110, y: 365 }, { x: 58, y: 365 }, { x: 58, y: 608 }, { x: 74, y: 608 }], hops: [{ x: 58, y: 455 }, { x: 58, y: 524 }, { x: 58, y: 574 }] },
    news: {
      pts: [{ x: 110, y: 365 }, { x: 58, y: 365 }, { x: 58, y: 725 }, { x: 74, y: 725 }],
      hops: [{ x: 58, y: 455 }, { x: 58, y: 524 }, { x: 58, y: 574 }, { x: 58, y: 620 }],
    },
    services: {
      pts: [{ x: 110, y: 365 }, { x: 58, y: 365 }, { x: 58, y: 782 }, { x: 74, y: 782 }],
      hops: [{ x: 58, y: 455 }, { x: 58, y: 524 }, { x: 58, y: 574 }, { x: 58, y: 620 }, { x: 58, y: 739 }],
    },
  },
  middle: {
    "browser-dashboards": { pts: [{ x: 190, y: 38 }, { x: 190, y: 90 }] },
    "dashboards-db": { pts: [{ x: 190, y: 156 }, { x: 190, y: 176 }] },
    "search-internet": { pts: [{ x: 306, y: 584 }, { x: 320, y: 584 }, { x: 320, y: 666 }], hops: [{ x: 320, y: 620 }] },
    "scraper-internet": { pts: [{ x: 190, y: 632 }, { x: 190, y: 666 }] },
  },
  labels: [
    { edge: "browser-dashboards", x: 197, y: 84, anchor: "start", lines: ["HTTPS"] },
    { edge: "dashboards-db", x: 197, y: 169, anchor: "start", lines: ["Read data, write sign-ins"] },
    { edge: "browser-stock", x: 70, y: 16.5, anchor: "middle", lines: ["Engine WebSocket stream"] },
    { edge: "browser-prediction", x: 236, y: 62, anchor: "start", lines: ["Engine WebSocket stream"] },
    { edge: "stock-db", x: 64, y: 236, anchor: "start", lines: ["Own trading state"] },
  ],
})

export const LAYOUTS = { wide: WIDE, tall: TALL } as const

/** How far from the browser each edge is, for the intro's wave. */
export const DEPTH: Record<EdgeId, number> = Object.fromEntries(
  (Object.keys(EDGES) as EdgeId[]).map((id) => [id, EDGES[id].from === "browser" ? 0 : id.endsWith("-internet") ? 2 : 1]),
) as Record<EdgeId, number>

// ── Timeline ────────────────────────────────────────────────────────────────────────────────────

/** Words in the nodes that light up while data reaches them. */
export type HotKey =
  | "dashboards:crypto"
  | "dashboards:stock"
  | "dashboards:prediction"
  | "llm:agents"
  | "llm:summaries"
  | "history:bars"
  | "history:archive"
  | "internet:articles"
  | "services:kraken"
  | "services:alpaca"
  | "services:kalshi"
  | "news:sources"

/** A packet along an edge: forward (caller to callee) or `back`. Minor ones are background traffic. */
export type Hop = { t: number; dur: number; edge: EdgeId; back: boolean; bot: Bot; major: boolean }

export type Cue =
  | { t: number; bot: Bot; kind: "state"; label: string }
  | { t: number; bot: Bot; kind: "lit"; key: HotKey; dur: number }
  | { t: number; bot: Bot; kind: "think"; dur: number }
  | { t: number; bot: Bot; kind: "check" }

/**
 * What differs between the bots' episodes: what wakes the agent (`watch`, read from the news
 * sources or the paper account, and the engine's status then), and the words they light up: the
 * paper account it trades, what it reads in the history store and the dashboard that shows it.
 */
export const EPISODE: Record<Bot, { watch: "news" | "services"; woke: string; account: HotKey; history: HotKey; dashboard: HotKey }> = {
  stock: { watch: "services", woke: "Setup found", account: "services:alpaca", history: "history:bars", dashboard: "dashboards:stock" },
  crypto: { watch: "news", woke: "Breaking news", account: "services:kraken", history: "history:archive", dashboard: "dashboards:crypto" },
  prediction: { watch: "news", woke: "Breaking news", account: "services:kalshi", history: "history:bars", dashboard: "dashboards:prediction" },
}

/** Seconds per loop. Each bot's agent runs one episode per loop, a third of a loop after the one before. */
export const LOOP = 24
export const OFFSET = Object.fromEntries(BOTS.map((bot, i) => [bot, (LOOP / BOTS.length) * i])) as Record<Bot, number>

/** The script below is written at a calm pace and played a little faster. */
const PACE = 0.75

/** Where each step (Watch, Look up, Decide) of an episode starts, then where the episode ends, in seconds. */
export const PHASES = [0, 1.5, 5.7, 10.6].map((t) => t * PACE)

/** An engine's status between episodes: the agent sleeps, and code keeps watching. */
export const REST = "Watching"

/** The duration of the intro's wave, played once before the first loop. */
export const INTRO = 1.95

function build() {
  const hops: Hop[] = []
  const cues: Cue[] = []
  for (const bot of BOTS) {
    const at = (t: number) => (OFFSET[bot] + t * PACE) % LOOP
    const go = (t: number, edge: EdgeId, dur: number, back = false) => hops.push({ t: at(t), dur: dur * PACE, edge, back, bot, major: true })
    const say = (t: number, label: string) => cues.push({ t: at(t), bot, kind: "state", label })
    const lit = (t: number, key: HotKey, dur = 1.1) => cues.push({ t: at(t), bot, kind: "lit", key, dur: dur * PACE })
    const think = (t: number, dur: number) => cues.push({ t: at(t), bot, kind: "think", dur: dur * PACE })
    const e = (to: Shared) => `${bot}-${to}` as const
    const { watch, woke, account, history, dashboard } = EPISODE[bot]

    // Watch: code in the engine watches everything and wakes the agent when something matters
    // ("The agent" in docs/CRYPTO.md and docs/STOCK.md). Here crypto's wakes for news that a second
    // source confirms, the prediction bot's for news about a market it holds, stock's for a setup
    // its screen finds in the minute bars from Alpaca.
    go(0, e(watch), 0.8, true)
    go(0.2, e(watch), 0.8, true)
    lit(0, watch === "news" ? "news:sources" : account)
    say(0.8, woke)

    // Look up: the agent reads its brief on the model, then looks things up a step at a time: a
    // quote, past news or bars in the history store, its past decisions in its own database. The
    // labels follow the Agent page's steps (packages/ui/src/agent.tsx), short enough for the phone
    // layout's engine cards.
    say(1.5, "Agent woke")
    go(1.5, e("llm"), 0.35)
    think(1.85, 0.45)
    lit(1.85, "llm:agents", 5)
    go(2.3, e("llm"), 0.35, true)
    say(2.65, "Looking up")
    go(2.65, e("services"), 0.35)
    go(3, e("services"), 0.35, true)
    go(3.35, e("llm"), 0.3)
    think(3.65, 0.35)
    go(4, e("llm"), 0.3, true)
    go(4.3, e("history"), 0.35)
    lit(4.65, history, 0.9)
    go(4.65, e("history"), 0.35, true)
    go(5, e("db"), 0.35)
    go(5.35, e("db"), 0.35, true)

    // Decide: the agent answers, its limits and the risk engine check the order in code, and it goes
    // to the paper account. The fill is recorded in the database and streamed live, and a dashboard reads it.
    say(5.7, "Agent deciding")
    go(5.7, e("llm"), 0.35)
    think(6.05, 0.8)
    go(6.85, e("llm"), 0.35, true)
    say(7.2, "Risk check")
    cues.push({ t: at(7.2), bot, kind: "check" })
    say(7.6, "Placing order")
    go(7.6, e("services"), 0.5)
    lit(8.1, account)
    go(8.25, e("services"), 0.5, true)
    say(8.75, "Order filled")
    go(8.75, e("db"), 0.5)
    for (const t of [8.75, 8.9, 9.05]) go(t, `browser-${bot}`, 0.7, true)
    go(9.3, "browser-dashboards", 0.35)
    lit(9.65, dashboard)
    go(9.65, "dashboards-db", 0.3)
    go(9.95, "dashboards-db", 0.3, true)
    go(10.25, "browser-dashboards", 0.35, true)
    say(10.6, REST)
  }

  // Background traffic, the same every loop: live prices and events down each stream, market data
  // from each bot's paper account and news from the sources into each engine. And while the next
  // bot's agent is at work, each news engine fetches an article page through the scraper and has
  // the model summarize it.
  let seed = 7
  const rand = () => {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  for (const bot of BOTS) {
    for (let t = rand() * 1.4; t < LOOP - 1; t += 1.4 + rand() * 1.1) hops.push({ t, dur: 0.9, edge: `browser-${bot}`, back: true, bot, major: false })
    for (let t = 0.6 + rand() * 1.5; t < LOOP - 1; t += 2.1 + rand() * 1.3) hops.push({ t, dur: 0.8, edge: `${bot}-services`, back: true, bot, major: false })
    for (let t = 1.2 + rand() * 2; t < LOOP - 1; t += 2.6 + rand() * 1.6) hops.push({ t, dur: 0.85, edge: `${bot}-news`, back: true, bot, major: false })
    const t0 = (OFFSET[bot] + LOOP / BOTS.length + 1.6) % LOOP
    const bg = (t: number, edge: EdgeId, dur: number, back = false) => hops.push({ t: t0 + t, dur, edge, back, bot, major: false })
    bg(0, `${bot}-scraper`, 0.45)
    bg(0.45, "scraper-internet", 0.4)
    bg(0.85, "scraper-internet", 0.4, true)
    bg(1.25, `${bot}-scraper`, 0.45, true)
    bg(1.7, `${bot}-llm`, 0.4)
    bg(2.7, `${bot}-llm`, 0.4, true)
    cues.push({ t: t0 + 0.85, bot, kind: "lit", key: "internet:articles", dur: 0.8 })
    cues.push({ t: t0 + 2.1, bot, kind: "lit", key: "llm:summaries", dur: 0.8 })
  }
  return { hops: hops.sort((a, b) => a.t - b.t), cues: cues.sort((a, b) => a.t - b.t) }
}

export const TIMELINE = build()

/** Which step of its episode a bot is in at loop time `t`, and how far through it; null between episodes. */
export function phaseAt(bot: Bot, t: number): { step: number; p: number } | null {
  const rel = (t - OFFSET[bot] + LOOP) % LOOP
  for (let i = 0; i < 3; i++) if (rel < PHASES[i + 1]) return { step: i, p: (rel - PHASES[i]) / (PHASES[i + 1] - PHASES[i]) }
  return null
}

/** A bot's engine state at loop time `t`: its latest state cue, wrapping from the previous loop. */
export function stateAt(bot: Bot, t: number): Extract<Cue, { kind: "state" }> {
  const states = TIMELINE.cues.filter((c): c is Extract<Cue, { kind: "state" }> => c.kind === "state" && c.bot === bot)
  return states.findLast((c) => c.t <= t) ?? states[states.length - 1]
}
