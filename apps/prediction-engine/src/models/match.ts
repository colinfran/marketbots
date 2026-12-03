import { marketDay } from "@mb/prediction-core/time"
import type { Game, Team } from "../feeds/espn"

/**
 * Matching Kalshi's team labels ("Los Angeles C", "North Dakota St.", "Tottenham") to the games
 * ESPN and The Odds API list ("LA Clippers", "North Dakota State Bison", "Tottenham Hotspur"), by
 * name and date. A wrong match prices the wrong question, so every match is strict: both teams
 * must match, the date must agree within a day, and a tie between two games is no match.
 */

/** Lowercase words without accents or punctuation; "State" and "Saint" are both "st", "&" is "and", "LA" is "Los Angeles". */
export const normName = (s: string) =>
  s
    .replace(/ø/gi, "o")
    .replace(/æ/gi, "ae")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map((w) => (w === "state" || w === "saint" ? "st" : w === "la" ? "los angeles" : w))
    .join(" ")
    .replace(/^nc st\b/, "north carolina st")
    .replace(/^ul (monroe|lafayette)\b/, "louisiana $1")

/** The names a team goes by, normalized. */
export const teamAliases = (t: Team): string[] => {
  const names = [t.name, t.location, t.short, t.location && t.nickname ? `${t.location} ${t.nickname}` : ""]
  return [...new Set(names.filter(Boolean).map(normName).filter(Boolean))]
}

const prefixMatch = (lw: string[], aw: string[]) => {
  if (lw.length > aw.length) return false
  const last = lw.at(-1)!
  return lw.slice(0, -1).every((w, i) => w === aw[i]) && aw[lw.length - 1]!.startsWith(last) && (lw.length > 1 || last.length >= 4)
}

/** The label's words appear together somewhere in the alias ("eindhoven" in "psv eindhoven"). */
const innerMatch = (l: string, alias: string) => l.length >= 4 && ` ${alias} `.includes(` ${l} `)

/**
 * How well a Kalshi label names a team: 3 exact, 2 a word prefix ("tottenham" of "tottenham
 * hotspur", "los angeles c" of "los angeles clippers": every word equal but the label's last,
 * which may be a prefix of the alias's word; a one-word prefix needs 4 letters), 1 a weaker form
 * ("eindhoven" inside "psv eindhoven", "miami (fl)" as "miami", "grambling st" as "grambling"),
 * 0 otherwise. The opponent and the date must match too, so a weak form rarely picks a wrong game.
 */
export const labelScore = (label: string, team: Team): number => {
  const l = normName(label)
  if (!l) return 0
  const aliases = teamAliases(team)
  let best = 0
  const lw = l.split(" ")
  for (const alias of aliases) {
    if (alias === l) return 3
    if (prefixMatch(lw, alias.split(" "))) best = 2
  }
  if (best) return best
  // Kalshi writes ø as "oe" ("Bodoe/Glimt").
  const weaker = [l, normName(label.replace(/\([^)]*\)/g, "")), l.replace(/ st$/, ""), l.replace(/oe\b/g, "o")].filter((x, i, xs) => x && xs.indexOf(x) === i)
  for (const w of weaker) for (const alias of aliases) if (alias === w || innerMatch(w, alias) || (w !== l && prefixMatch(w.split(" "), alias.split(" ")))) return 1
  return 0
}

export type GameMatch = {
  game: Game
  /** Whether the first of the two Kalshi labels is the home team. */
  aIsHome: boolean
  /** 0–1: 1 when both names matched exactly. */
  quality: number
}

const codeOf = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "")

/**
 * The game two Kalshi labels name, on the Kalshi event's New York date (±1 day), or null. `codes`
 * is the event ticker's team-code run ("PITJAC"): when it is exactly the two ESPN abbreviations it
 * counts as a name match for the teams it covers.
 */
export const matchGame = (games: Game[], a: string, b: string, day: string | null, codes?: string | null): GameMatch | null => {
  const scored: { m: GameMatch; score: number }[] = []
  for (const g of games) {
    let dayBonus = 0
    if (day) {
      const gd = marketDay(g.start)
      if (gd === day) dayBonus = 1
      else if (Math.abs(Date.parse(`${gd}T12:00:00Z`) - Date.parse(`${day}T12:00:00Z`)) > 86_400_000) continue
    }
    const run = codes ? codeOf(codes) : ""
    const homeFirst = Boolean(run && g.home.abbr && g.away.abbr && run === codeOf(g.home.abbr + g.away.abbr))
    const awayFirst = Boolean(run && g.home.abbr && g.away.abbr && run === codeOf(g.away.abbr + g.home.abbr))
    const orient = (aHome: boolean) => {
      const sa = labelScore(a, aHome ? g.home : g.away)
      const sb = labelScore(b, aHome ? g.away : g.home)
      return sa > 0 && sb > 0 ? sa + sb : 0
    }
    const h = orient(true)
    const w = orient(false)
    let m: GameMatch | null = null
    let score = 0
    if (h !== w) {
      m = { game: g, aIsHome: h > w, quality: Math.min(1, Math.max(h, w) / 6) }
      score = Math.max(h, w) + (homeFirst || awayFirst ? 1 : 0)
    } else if (h === 0 && (homeFirst || awayFirst)) {
      // Names failed but the ticker's code run is exactly the two abbreviations, first team first.
      m = { game: g, aIsHome: homeFirst, quality: 0.5 }
      score = 3
    }
    if (m) scored.push({ m, score: score + dayBonus })
  }
  if (!scored.length) return null
  scored.sort((x, y) => y.score - x.score)
  if (scored.length > 1 && scored[1]!.score === scored[0]!.score && scored[1]!.m.game.id !== scored[0]!.m.game.id) return null
  return scored[0]!.m
}

/** Which side of a matched game a market's own team label is: "home", "away", or null when unclear. */
export const sideOf = (match: GameMatch, label: string, code?: string | null): "home" | "away" | null => {
  const g = match.game
  const h = labelScore(label, g.home)
  const w = labelScore(label, g.away)
  if (h > w) return "home"
  if (w > h) return "away"
  if (code) {
    const c = codeOf(code)
    if (g.home.abbr && codeOf(g.home.abbr) === c) return "home"
    if (g.away.abbr && codeOf(g.away.abbr) === c) return "away"
  }
  return null
}
