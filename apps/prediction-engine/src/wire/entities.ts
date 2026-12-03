import { entityKey, slug, type Category } from "@mb/prediction-core/markets"
import { CITIES, COUNTRIES, type City } from "./tables/places"
import { KNOWN_PEOPLE, NAME_PARTICLES, NAME_SUFFIXES, NON_PERSON_WORDS } from "./tables/people"
import { CLUB_NAMES, NCAA_NAMES, PRO_TEAMS, type ProLeague, type TeamRow } from "./tables/teams"
import { ASSETS, ORGS, TOPICS, type Thing } from "./tables/things"
import { COMMON_FIRST_NAMES, COMMON_SURNAMES, COMMON_WORDS, GEO_NAMES, GEO_PHRASES } from "./tables/words"

/**
 * The news engine's symbols are entities, not tickers: the teams, people, places, assets,
 * organizations and topics a market is about (`team:nfl:kc`, `person:donald-trump`, `city:den`,
 * `asset:btc`, `org:fed`, `topic:strait-of-hormuz`). `entitiesOf` reads them from one market's own
 * text: its title, sub-titles, event title, series and rules; the EntityIndex keeps them for the
 * whole universe, with the names news uses for each (aliases), and finds them in a headline.
 *
 * How a market's entities are found:
 *
 *   - Major US leagues (NFL, NBA, NHL, MLB, MLS, WNBA): Kalshi's own team names ("Los Angeles R",
 *     "Kansas City") looked up in the league's table (tables/teams.ts); a game's markets name both
 *     teams in their rules ("the Kansas City vs Los Angeles R Pro Football game").
 *   - Other team sports (college, soccer, esports, other leagues): both sides of "the A vs B … game"
 *     in the rules, and the market's subject ("Vanderbilt wins"), keyed by name.
 *   - People: a player before a stat ("Isaac TeSlaa: 70+ receiving yards"), a winner ("Xander
 *     Schauffele finishes top 10"), a name in a question ("Will Howard Lutnick be out…"), a
 *     sub-title that is a name ("Cory Booker"), and the hand-written list (tables/people.ts) for
 *     the ones written as "Trump" or "the President".
 *   - Weather cities from the rules' station ("recorded at Denver (CLIDEN)").
 *   - Assets, organizations and topics by series or title (tables/things.ts); countries by name.
 *   - Films, shows, albums and games (entertainment charts and awards) as topics.
 *
 * Aliases: the tables' names, plus the names as the markets write them when they are distinctive
 * (not an everyday word, a state or a big city), plus a person's last name when it is uncommon. An
 * alias two entities share is dropped from both (unless a table gives it to just one of them), so
 * "Giants" or "Johnson" never tags anything.
 */

/** What the index reads from a market (a MarketDoc has all of it, with `_id` as the ticker). */
export type EntityInput = {
  ticker: string
  event_ticker: string
  series_ticker: string
  category: Category
  tags: string[]
  title: string
  yes_sub_title: string | null
  no_sub_title: string | null
  event_title: string | null
  rules: string | null
}

/** One entity a market names: its key, a display label, and alias candidates. */
export type Mention = {
  key: string
  label: string
  /** From the hand-written tables: always aliases (unless another table entry shares them). */
  curated: string[]
  /** As the market writes it: aliases only when distinctive. */
  harvested: string[]
}

// ── Text helpers ────────────────────────────────────────────────────────────

const clean = (s: string | null | undefined) =>
  (s ?? "")
    .replace(/\*\*/g, "")
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim()

const stripAccents = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "")

/** Words and numbers of a text, accents stripped ("Ocasio-Cortez" → Ocasio, Cortez; "S&P" → S, P). */
export const tokenize = (text: string): string[] => stripAccents(text).match(/[\p{L}\p{N}]+/gu) ?? []

/** An alias's comparison key: its tokens, lowercased. */
const aliasKey = (alias: string) => tokenize(alias).join(" ").toLowerCase()

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const wordRes = new Map<string, RegExp>()
/** Whether `phrase` occurs in `text` as whole words, exactly as written. */
const hasWord = (text: string, phrase: string) => {
  let re = wordRes.get(phrase)
  if (!re) {
    re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(phrase)}(?![\\p{L}\\p{N}])`, "u")
    wordRes.set(phrase, re)
  }
  return re.test(text)
}

// ── Names ───────────────────────────────────────────────────────────────────

const NAME_TOKEN = /^(?:\p{Lu}[\p{Ll}\p{M}'.-]*(?:[-'](?:\p{Lu}|\p{Ll})[\p{L}\p{M}'.-]*)*|\p{Lu}\p{Ll}*\p{Lu}[\p{L}\p{M}'.-]*|(?:\p{Lu}\.){1,3})$/u
const LEADING = new Set(["will", "what", "who", "where", "when", "which", "how", "does", "do", "is", "are", "can", "should", "has", "have", "did", "if", "the", "a", "an"])

/**
 * The name as a person's, or null: 2 to 5 capitalized words (particles such as "de" or "van" and
 * suffixes such as "Jr." allowed), no digits, no word that never appears in a person's name, and
 * not a place.
 */
export const asPerson = (raw: string): string | null => {
  let s = clean(raw)
    .replace(/\s*\((?:Protected|[A-Z]{2,4})\)$/, "")
    .replace(/'s?$/, "")
    .trim()
  // "Xu, Zhihang" (chess pairings) → "Zhihang Xu".
  const comma = /^([\p{Lu}][\p{L}'-]+), ([\p{Lu}][\p{L}' -]+)$/u.exec(s)
  if (comma) s = `${comma[2]} ${comma[1]}`
  if (!s || /\d/.test(s) || s.length > 60) return null
  const tokens = s.split(" ")
  if (tokens.length < 2 || tokens.length > 5) return null
  let capitalized = 0
  for (const t of tokens) {
    const lower = t.toLowerCase().replace(/[.']+$/, "")
    if (NAME_PARTICLES.has(t)) continue
    if (NAME_SUFFIXES.has(t.toLowerCase())) continue
    if (NON_PERSON_WORDS.has(lower)) return null
    if (!NAME_TOKEN.test(t) || t.length === 1) return null
    // An abbreviation in capitals ("GTA", "NFL") isn't part of a name; initials have periods.
    if (t.length > 1 && t === t.toUpperCase() && !t.includes(".")) return null
    capitalized += 1
  }
  if (capitalized < 2) return null
  if (GEO_PHRASES.has(s.toLowerCase())) return null
  return s
}

/** The longest run of name-like words at the start of a text ("Isaac TeSlaa: 70+" → "Isaac TeSlaa"). */
const leadingName = (text: string): string | null => {
  const words = clean(text).split(" ")
  const out: string[] = []
  for (const w of words) {
    const t = w.replace(/[:,?]+$/, "")
    if (NAME_TOKEN.test(t) || NAME_PARTICLES.has(t) || NAME_SUFFIXES.has(t.toLowerCase())) out.push(t)
    else if (/^\p{Lu}[\p{L}'.-]*'s?$/u.test(t)) {
      out.push(t)
      break
    } else break
    if (w !== t) break
  }
  while (out.length && LEADING.has(out[0].toLowerCase())) out.shift()
  return out.length ? asPerson(out.join(" ")) : null
}

/** Every person-like run of capitalized words in a text ("…that Cory Booker publicly backs Chuck Schumer…"). */
const namesIn = (text: string): string[] => {
  const out: string[] = []
  const words = clean(text).split(" ")
  let run: string[] = []
  const flush = () => {
    while (run.length && LEADING.has(run[0].toLowerCase())) run.shift()
    const name = run.length >= 2 ? asPerson(run.join(" ")) : null
    if (name) out.push(name)
    run = []
  }
  for (const w of words) {
    const t = w.replace(/[:,?;!"]+$/, "").replace(/^["(]+/, "")
    const corp = /^(Inc|Corp|Corporation|Ltd|Co|LLC|plc)\.?,?$/.test(t)
    if (corp) {
      run = []
      continue
    }
    if (NAME_TOKEN.test(t.replace(/'s$/, "")) || (run.length && (NAME_PARTICLES.has(t) || NAME_SUFFIXES.has(t.toLowerCase())))) {
      run.push(t.replace(/'s$/, ""))
      if (w !== t || /'s$/.test(t)) flush()
    } else flush()
  }
  flush()
  return out
}

/** A person's last name ("Patrick Mahomes" → "Mahomes", "Chris Van Hollen" → "Van Hollen", "Joe Milton III" → "Milton"). */
export const lastName = (name: string): string | null => {
  const tokens = name.split(" ").filter((t) => !NAME_SUFFIXES.has(t.toLowerCase()))
  if (tokens.length < 2) return null
  const last = tokens[tokens.length - 1]
  const before = tokens[tokens.length - 2]
  return tokens.length >= 3 && NAME_PARTICLES.has(before.toLowerCase()) ? `${before} ${last}` : last
}

/** Whether a last name alone can stand for a person: long enough and not common. */
const distinctiveLastName = (last: string) => {
  const key = aliasKey(last)
  return key.replace(/ /g, "").length >= 4 && !COMMON_SURNAMES.has(key) && !COMMON_WORDS.has(key) && !GEO_NAMES.has(key) && !COMMON_FIRST_NAMES.has(key)
}

/** Whether a name as a market writes it is distinctive enough to be an alias by itself. */
export const distinctiveName = (name: string, kind: string): boolean => {
  const tokens = tokenize(name)
  if (!tokens.length) return false
  const key = tokens.join(" ").toLowerCase()
  if (key.replace(/ /g, "").length < 3 || GEO_PHRASES.has(key) || GEO_PHRASES.has(clean(name).toLowerCase())) return false
  if (tokens.length === 1) return kind !== "topic" && key.length >= 4 && !COMMON_WORDS.has(key) && !GEO_NAMES.has(key) && !COMMON_SURNAMES.has(key) && !COMMON_FIRST_NAMES.has(key) && !/^\d+$/.test(key)
  return true
}

// ── Collecting a market's entities ──────────────────────────────────────────

class Found {
  private readonly map = new Map<string, Mention>()

  add(key: string, label: string, { curated = [], harvested = [] }: { curated?: string[]; harvested?: string[] } = {}) {
    const m = this.map.get(key)
    if (m) {
      for (const c of curated) if (!m.curated.includes(c)) m.curated.push(c)
      for (const h of harvested) if (!m.harvested.includes(h)) m.harvested.push(h)
      return
    }
    this.map.set(key, { key, label, curated: [...new Set(curated)], harvested: [...new Set(harvested)] })
  }

  person(name: string) {
    const known = KNOWN_PEOPLE.find((p) => p.name === name || p.aliases.includes(name))
    if (known) return this.add(entityKey("person", known.name), known.name, { curated: known.aliases })
    this.add(entityKey("person", name), name, { harvested: [name] })
  }

  thing(t: Thing) {
    this.add(t.key, t.label, { curated: t.aliases })
  }

  has(key: string) {
    return this.map.has(key)
  }

  list(): Mention[] {
    return [...this.map.values()]
  }
}

// ── Sports ──────────────────────────────────────────────────────────────────

const PRO_PREFIX: [RegExp, ProLeague][] = [
  [/^KXWNBA/, "wnba"],
  [/^KXNFL/, "nfl"],
  [/^KXNBA/, "nba"],
  [/^KXNHL/, "nhl"],
  [/^KXMLB/, "mlb"],
  [/^KXMLS/, "mls"],
]

const INDIVIDUAL_TAGS = new Set(["tennis", "golf", "mma", "boxing", "chess", "wrestling", "motorsport", "racing", "formula 1", "nascar", "surfing", "darts", "snooker", "cycling", "skiing"])
const INDIVIDUAL_SERIES = /^KX(PGA|DPWT|DPWORLD|LPGA|LIV|ATP|WTA|ITF|UFC|MMA|PFL|RAF|BOXING|F1|NASCAR|INDY|MOTOGP|CHESS|BULLETBRAWL|TITLEDTUES|FSFRIDAY|WORLDCHESS|SURF)/

type SportGroup = { pro: ProLeague | null; group: string; individual: boolean }

export const sportGroup = (m: Pick<EntityInput, "series_ticker" | "tags">): SportGroup => {
  const pro = PRO_PREFIX.find(([re]) => re.test(m.series_ticker))?.[1] ?? null
  if (pro) return { pro, group: pro, individual: false }
  const tags = m.tags.map((t) => t.toLowerCase())
  if (/^KXNCAA/.test(m.series_ticker)) return { pro: null, group: "ncaa", individual: false }
  if (INDIVIDUAL_SERIES.test(m.series_ticker) || tags.some((t) => INDIVIDUAL_TAGS.has(t))) return { pro: null, group: tags.find((t) => INDIVIDUAL_TAGS.has(t)) ?? "individual", individual: true }
  if (tags.includes("soccer")) return { pro: null, group: "soccer", individual: false }
  if (tags.includes("esports")) return { pro: null, group: "esports", individual: false }
  const first = tags.find((t) => t !== "other")
  return { pro: null, group: first ? slug(first) : "sports", individual: false }
}

/** "the A vs B <league…> game|match|fight": both sides, cleaned of the words around them. */
const VS = /(.+?) (?:vs\.?|v\.?|versus) (.+?)(?= (?:(?:men's|women's) )?(?:professional|college|pro |nhl|nfl|nba|mlb|wnba|mls|cs2|counter-strike|valorant|dota 2|league of legends|overwatch|rocket league|call of duty|rainbow six|esoccer|ebasketball|soccer|basketball|football|hockey|baseball|tennis|cricket|volleyball|ufc|mma|boxing|t20|odi|rugby|darts|snooker|handball|lacrosse|softball|fide)\b| (?:match|game|fight|bout|tie) originally\b| originally scheduled\b)/i

/** Trailing words of a league's name ("Melbourne Victory Australia A League" → "Melbourne Victory"). */
const LEAGUE_WORD =
  /^(league|liga|serie|ligue|bundesliga|championship|premier|premiership|pro|primera|division|de|honor|copa|del|rey|eredivisie|scottish|japan|korea|australia|israeli|qatar|stars|uruguay|mexican|pacific|venezuelan|winter|colombian|dominican|puerto|rican|fight|night|world|chess|champions|two|mx|portugal|efl|epl|afc|knvb|apf|ufc|fide|australian|baseball|basketball|soccer|hockey|lacrosse|cricket|volleyball|[a-z]?\d+|[a-z]|\(.*\))$/i

const cleanSide = (s: string, left: boolean) => {
  let t = clean(s)
  if (left) {
    const lastThe = t.toLowerCase().lastIndexOf("the ")
    if (lastThe >= 0) t = t.slice(lastThe + 4)
    else t = t.replace(/^.*\b(?:in|during|between|of) /, "")
    t = t.split(": ").pop() ?? t
  }
  const words = t.split(" ")
  while (words.length > 1 && LEAGUE_WORD.test(words[words.length - 1])) words.pop()
  t = words.join(" ").replace(/\s*\([^)]*\)$/, "")
  return t
}

const sides = (rules: string): [string, string] | null => {
  const m = VS.exec(rules)
  if (!m) return null
  const a = cleanSide(m[1], true)
  const b = cleanSide(m[2], false)
  const ok = (x: string) => x && x.split(" ").length <= 7 && !/\b(points?|goals?|half|quarter|period|score[sd]?|wins?|tie)\b/i.test(x) && !/^\d/.test(x)
  return ok(a) && ok(b) ? [a, b] : null
}

const NOT_A_SIDE = /^(tie|draw|neither|either|both|over|under|yes|no|any|full game|game|the field|field|other|none|someone else)\b/i

/** The team or player a market is about, from "X wins…", "X: …", "Will X be/win…". */
const subjectOf = (rawTitle: string, rawSub: string): string | null => {
  const strip = (s: string) => s.replace(/^(?:Reg(?:ulation)? Time|Full Game|(?:1st|2nd|3rd|4th) (?:Half|Quarter|Period)): /i, "")
  const title = strip(rawTitle)
  const sub = strip(rawSub)
  const patterns = [/^(.+?) (?:wins|to win|To Advance|advances?|reaches|leads|finishes|makes the cut|over \d|by \d)\b/, /^Will (.+?) (?:be|win|make|finish|reach|rank|advance|qualify)\b/, /^(.+?): /]
  for (const re of patterns) {
    const m = re.exec(title)
    if (m && !NOT_A_SIDE.test(m[1]) && !LEADING.has(m[1].split(" ")[0].toLowerCase()) && !m[1].includes(": ")) return cleanSide(m[1], false)
  }
  if (sub && !/\d/.test(sub) && !NOT_A_SIDE.test(sub) && sub.split(" ").length <= 5 && !sub.includes(": ")) return cleanSide(sub, false)
  return null
}

/** College names: "Ohio St." and "Ohio State" are one program. */
const canonicalTeam = (name: string, group: string) => (group === "ncaa" ? name.replace(/\bSt\.?$/, "State") : name)

const teamVariants = (name: string, group: string): string[] => {
  const out = [name]
  if (group === "ncaa" && /\bSt\.?$/.test(name)) out.push(name.replace(/\bSt\.?$/, "State"))
  return out
}

const addTeam = (found: Found, group: string, name: string) => {
  const canonical = canonicalTeam(name, group)
  const curated = group === "ncaa" ? (NCAA_NAMES[name] ?? NCAA_NAMES[canonical] ?? []) : group === "soccer" ? (CLUB_NAMES[name] ?? []) : []
  found.add(entityKey("team", group, canonical), canonical, { curated, harvested: teamVariants(name, group) })
}

/** Nicknames two teams of the tables share ("Giants", "Rangers"): never an alias, whatever the season. */
const SHARED_NICKNAMES = (() => {
  const count = new Map<string, number>()
  for (const rows of Object.values(PRO_TEAMS)) for (const r of rows) for (const n of r.names) count.set(aliasKey(n), (count.get(aliasKey(n)) ?? 0) + 1)
  return new Set([...count].filter(([, c]) => c > 1).map(([k]) => k))
})()

const proRegexCache = new Map<ProLeague, { row: TeamRow; names: string[] }[]>()
const proRows = (league: ProLeague) => {
  let rows = proRegexCache.get(league)
  if (!rows) {
    // Longest names first, so "Los Angeles C" is tried before "Los Angeles".
    rows = PRO_TEAMS[league].map((row) => ({ row, names: [...row.kalshi, ...row.names].sort((a, b) => b.length - a.length) }))
    proRegexCache.set(league, rows)
  }
  return rows
}

const proTeamsIn = (league: ProLeague, text: string): TeamRow[] => proRows(league).filter(({ names }) => names.some((n) => hasWord(text, n))).map(({ row }) => row)

/** Series whose markets are about a person (awards, coaches, drafts, transfers) even in a team sport. */
const PERSON_SERIES = /AWARD|COACH|HEISMAN|MVP|LEADER|ROY$|POTM|ROTM|DRAFT|NEXTTEAM|JOINCLUB|HOBEY|ALLSTAR|SIXTH|CALDER|HART|NORRIS|VEZINA|ROSS|RICHARD|LINDSAY|STREAK|HIGHSCORE|PSEASON|MMAFIGHTNEXT/
/** Series whose sub-title is a team a person may join. */
const TEAM_PICK_SERIES = /NEXTTEAM|JOINCLUB/

const sports = (m: EntityInput, found: Found, t: Texts) => {
  const g = sportGroup(m)
  const all = [t.title, t.yes, t.no, t.event, t.rules].join(" | ")
  const personal = g.individual || PERSON_SERIES.test(m.series_ticker)
  const teams = new Set<string>()
  if (g.pro) {
    for (const row of proTeamsIn(g.pro, all)) {
      found.add(entityKey("team", g.pro, row.code), row.names[0] ?? row.kalshi[0], { curated: row.names.filter((n) => !SHARED_NICKNAMES.has(aliasKey(n))) })
      for (const n of [...row.kalshi, ...row.names]) teams.add(n)
    }
  }
  const vs = sides(t.rules)
  if (!g.individual && !(g.pro && teams.size)) {
    const names = new Set<string>()
    if (vs) for (const s of vs) if (!NOT_A_SIDE.test(s)) names.add(s)
    const subject = personal ? (TEAM_PICK_SERIES.test(m.series_ticker) ? t.yes : null) : subjectOf(t.title, t.yes)
    if (subject && /^\p{Lu}/u.test(subject) && !NOT_A_SIDE.test(subject) && !(g.pro && asPerson(subject))) {
      // The rules cut a name at a league word ("Las Vegas" of "Las Vegas Lacrosse"): keep the longer one.
      const shorter = [...names].find((n) => subject.startsWith(`${n} `))
      if (shorter) names.delete(shorter)
      if (![...names].some((n) => n === subject || n.startsWith(`${subject} `))) names.add(subject)
    }
    for (const n of names) {
      addTeam(found, g.group, n)
      teams.add(n)
    }
  }
  // People: a player before a stat ("Isaac TeSlaa: 70+"), the subject of an individual sport or an
  // award, a coach or a draft pick.
  const candidates: string[] = []
  const first = leadingName(t.title.split(": ")[0])
  if (first) candidates.push(first)
  for (const sub of [t.yes, t.no]) {
    if (!sub) continue
    const n = sub.includes(": ") ? leadingName(sub.split(": ")[0]) : personal && !TEAM_PICK_SERIES.test(m.series_ticker) ? (asPerson(sub) ?? leadingName(sub)) : null
    if (n) candidates.push(n)
  }
  if (personal) {
    candidates.push(...namesIn(t.title))
    const ifName = /^If (.+?) (?:records|wins|finishes|is|has|set|scores|leads|makes|advances|beats|shoots)\b/.exec(t.rules)
    const n = ifName ? leadingName(ifName[1]) : null
    if (n) candidates.push(n)
    if (g.individual && vs) for (const s of vs) if (asPerson(s)) candidates.push(asPerson(s)!)
  }
  for (const name of candidates) {
    if ([...teams].some((team) => team === name || team.startsWith(`${name} `) || name.startsWith(`${team} `))) continue
    found.person(name)
  }
}

// ── Weather ─────────────────────────────────────────────────────────────────

const cityByStation = new Map<string, City>(CITIES.flatMap((c) => c.stations.map((s) => [s, c] as const)))
const cityByName = new Map<string, City>(CITIES.flatMap((c) => c.names.map((n) => [n.toLowerCase(), c] as const)))

/** The city a market's name or station points at, from the tables; else the name itself. */
export const cityEntity = (name: string | null, station: string | null): { key: string; label: string; aliases: string[] } | null => {
  const c = (station ? cityByStation.get(station.replace(/^(CLI|K)/, "")) : undefined) ?? (name ? cityByName.get(name.toLowerCase().replace(/,? [A-Z]{2}$/i, "")) ?? cityByName.get(name.toLowerCase()) : undefined)
  if (c) return { key: entityKey("city", c.code), label: c.names[0], aliases: c.aliases }
  if (!name) return null
  return { key: entityKey("city", name.replace(/,.*$/, "")), label: name, aliases: [] }
}

const WEATHER_SERIES = /^KX(HIGH|LOW|TEMP|RAIN|SNOW|PRECIP)/

const weather = (m: EntityInput, found: Found, t: Texts) => {
  const r = t.rules
  let name: string | null = null
  let station: string | null = null
  let x: RegExpExecArray | null
  if ((x = /recorded at (.+?) \(((?:CLI|K)[A-Z]{3,4})\)/.exec(r))) [name, station] = [x[1], x[2]]
  else if ((x = /\bat (CLI[A-Z]{3}|K[A-Z]{3}) in (.+?)(?: in | on | between | during |,| is\b)/.exec(r))) [station, name] = [x[1], x[2]]
  else if ((x = /\bat ([A-Z][\w .'-]+?) \((K[A-Z]{3})\)/.exec(r))) [name, station] = [x[1], x[2]]
  else if ((x = /recorded at ([A-Z][\w .,'-]+?) for /.exec(r))) name = x[1]
  else if ((x = /\b(?:in|at) ([A-Z][\w.'-]+(?: [A-Z][\w.'-]+){0,3})(?: on| in| between| during|\?)/.exec(t.title))) name = x[1]
  else if ((x = /^([A-Z][\w.'-]+(?: [A-Z][\w.'-]+){0,3})(?: ·| days with)/.exec(t.title))) name = x[1]
  if (name === "Central Park, New York City") name = "New York City"
  const city = cityEntity(name, station)
  if (city) found.add(city.key, city.label, { curated: city.aliases, harvested: name ? [name] : [] })
}

// ── Everything else ─────────────────────────────────────────────────────────

/** Entertainment series whose subjects are works (films, shows, songs, albums, games, books), not people. */
const WORK_TAGS = new Set(["movies", "movie charts", "netflix", "tv charts", "television", "rotten tomatoes", "video games", "music charts", "new music", "collectibles", "pokémon"])
const NOT_A_SUBJECT = /^(above|below|at least|at most|over|under|between|more than|fewer than|less than|exactly|before|after|yes|no|tie|none|other|in \d|\d|[<>≥≤$+-])/i

/** Entertainment markets about a performer, whose names needn't start with a common first name. */
const PERFORMER = /\b(Actor|Actress|Director|Artist|Host|Performer|perform|Person of the Year|Rookie|Player)\b|ACT(O|R)\b|DIR\b|HOST|PERFORM/

/** Categories whose questions name people ("Will Howard Lutnick be out…"); elsewhere only a sub-title that is a name counts. */
const PEOPLE_CATEGORIES = new Set<Category>(["politics", "elections", "world", "entertainment", "health", "other"])

const CORP_SUFFIX = /(?:,? (?:Inc|Corp|Corporation|Co|Ltd|plc|Holdings|Group|Company|& Co)\.?)+$/

const orgName = (raw: string) =>
  clean(raw)
    .replace(/^The /, "")
    .replace(CORP_SUFFIX, "")
    .replace(/'s$/, "")
    .trim()

const others = (m: EntityInput, found: Found, t: Texts) => {
  const head = [t.title, t.yes, t.no, t.event].join(" | ")
  for (const [p, spot] of KNOWN_SPOTS) if (spot.test(head)) found.person(p.name)
  for (const thing of [...ASSETS, ...ORGS, ...TOPICS]) if (thing.series?.test(m.series_ticker) || thing.spot?.test(head)) found.thing(thing)
  for (const c of COUNTRIES) if (c.aliases.some((a) => hasWord(head, a))) found.add(entityKey("topic", c.name), c.name, { curated: c.aliases })

  const works = m.category === "entertainment" && m.tags.some((tag) => WORK_TAGS.has(tag.toLowerCase()))
  // Companies: "What will Lululemon say during their next earnings call?", "Will Ulta Beauty, Inc. report…".
  let company: string | null = null
  let x: RegExpExecArray | null
  if ((x = /^What will (.+?) say during (?:their|its) next earnings call/.exec(t.title))) company = x[1]
  else if ((x = /^Will (.+?(?:,? (?:Inc|Corp|Corporation|Ltd|plc)\.?)) report\b/.exec(t.title))) company = x[1]
  if (company) {
    const name = orgName(company)
    if (name && !ORGS.some((o) => found.has(o.key) && o.spot?.test(name))) found.add(entityKey("org", name), name, { harvested: [name] })
  }

  if (works) {
    const rt = /^(.+?) Rotten Tomatoes score/.exec(t.title)
    const work = rt ? rt[1] : t.yes && !NOT_A_SUBJECT.test(t.yes) ? t.yes : null
    if (work) {
      const base = work.replace(/: (Season|Limited Series|Part|Volume|Vol\.) .*$/i, "")
      found.add(entityKey("topic", work), work, { harvested: base !== work ? [work, base] : [work] })
      return
    }
  }
  if (m.category === "mentions") {
    // "What will Jensen Huang say during…": the speaker; the sub-title is the word to be said.
    const speaker = /^What will (.+?) say\b/.exec(t.title)
    const n = speaker && !company ? asPerson(speaker[1]) : null
    if (n) found.person(n)
    return
  }
  // Names in the question itself only where markets are about people; elsewhere a capitalized run
  // is more often a product or an index ("Dow Jones", "Big Mac").
  const names = new Set(PEOPLE_CATEGORIES.has(m.category) ? namesIn(t.title) : [])
  const sub = asPerson(t.yes)
  if (sub) names.add(sub)
  // Entertainment questions name songs and shows as often as people: a name must start like one,
  // unless the market is about a performer.
  if (m.category === "entertainment" && !PERFORMER.test(`${t.title} ${m.series_ticker}`)) {
    for (const n of names) if (!COMMON_FIRST_NAMES.has(n.split(" ")[0].toLowerCase())) names.delete(n)
  }
  for (const n of names) if (!company || !orgName(company).startsWith(n)) found.person(n)
}

/** How each hand-listed person is spotted in a market's text (their `spot`, else any alias as a whole word). */
const KNOWN_SPOTS = KNOWN_PEOPLE.map((p) => [p, p.spot ?? new RegExp(`\\b(${p.aliases.map(escapeRe).join("|")})\\b`)] as const)

type Texts = { title: string; yes: string; no: string; event: string; rules: string }

/** Every entity a market names, with alias candidates (the index turns them into aliases). */
export const mentionsOf = (m: EntityInput): Mention[] => {
  const t: Texts = { title: clean(m.title), yes: clean(m.yes_sub_title), no: clean(m.no_sub_title), event: clean(m.event_title), rules: clean(m.rules) }
  const found = new Found()
  if (m.category === "sports") sports(m, found, t)
  else if (m.category === "weather" || WEATHER_SERIES.test(m.series_ticker)) {
    weather(m, found, t)
    for (const thing of TOPICS) if (thing.series?.test(m.series_ticker)) found.thing(thing)
  } else others(m, found, t)
  return found.list()
}

/** The entity keys a market names (entityKey(...) from @mb/prediction-core/markets): teams, people, cities, assets, orgs, topics. */
export const entitiesOf = (m: EntityInput): string[] => mentionsOf(m).map((x) => x.key)

// ── The index ───────────────────────────────────────────────────────────────

type Alias = {
  text: string
  tokens: string[]
  lower: string[]
  ci: boolean
  entity: string
  /** A person's last name alone: the person's own first name (lowercase), to tell "Denis Villeneuve" from them. */
  first?: string
  /** Matches only in a text that also says this (a city's name in a weather story). */
  context?: RegExp
}

/** A city's name counts only in a weather story: "Miami" in a sports headline is the team. */
const WEATHER_CONTEXT = /\b(weather|forecast|temperatures?|degrees|°|heat|cold|freez\w*|frost|snow\w*|rain\w*|storms?|wind|chill|blizzard|ice|sleet|hail|floods?|flooding|hurricane|tropical|tornado\w*|thunderstorms?|drought|wildfire|smoke|nws|national weather service)\b/i

type Entry = { key: string; label: string; curated: Set<string>; harvested: Set<string>; markets: Set<string>; series: Set<string> }

/** Head-to-head events (a tennis match, a fight, a soccer game's three markets) share their entities. */
const HEAD_TO_HEAD_MAX = 3

/**
 * Entities ↔ aliases ↔ markets for the whole universe, rebuilt by `setMarkets` after every universe
 * refresh. `find` spots the entities a text names (whole words; an alias written with capitals
 * matches only as written, or in an all-capitals headline).
 */
export class EntityIndex {
  private entries = new Map<string, Entry>()
  private byTicker = new Map<string, string[]>()
  private bySeriesMap = new Map<string, string[]>()
  private finalAliases = new Map<string, string[]>()
  private byFirst = new Map<string, Alias[]>()
  private readonly cache = new Map<string, { sig: string; mentions: Mention[] }>()
  private readonly memo = new Map<string, string[]>()

  setMarkets(markets: EntityInput[]): void {
    const entries = new Map<string, Entry>()
    const byTicker = new Map<string, string[]>()
    const seen = new Set<string>()
    const events = new Map<string, EntityInput[]>()
    for (const m of markets) {
      seen.add(m.ticker)
      const sig = `${m.title}|${m.yes_sub_title}|${m.no_sub_title}|${m.event_title}|${m.rules?.length ?? 0}|${m.category}`
      let hit = this.cache.get(m.ticker)
      if (!hit || hit.sig !== sig) {
        hit = { sig, mentions: mentionsOf(m) }
        this.cache.set(m.ticker, hit)
      }
      byTicker.set(
        m.ticker,
        hit.mentions.map((x) => x.key),
      )
      for (const x of hit.mentions) {
        let e = entries.get(x.key)
        if (!e) {
          e = { key: x.key, label: x.label, curated: new Set(), harvested: new Set(), markets: new Set(), series: new Set() }
          entries.set(x.key, e)
        }
        for (const c of x.curated) e.curated.add(c)
        for (const h of x.harvested) e.harvested.add(h)
        e.markets.add(m.ticker)
        e.series.add(m.series_ticker)
      }
      if (m.category === "sports") {
        const list = events.get(m.event_ticker) ?? []
        list.push(m)
        events.set(m.event_ticker, list)
      }
    }
    for (const ticker of [...this.cache.keys()]) if (!seen.has(ticker)) this.cache.delete(ticker)
    // A match's markets are each about one side; news about either side matters to all of them.
    for (const list of events.values()) {
      if (list.length < 2 || list.length > HEAD_TO_HEAD_MAX) continue
      const union = [...new Set(list.flatMap((m) => byTicker.get(m.ticker) ?? []))]
      for (const m of list) {
        byTicker.set(m.ticker, union)
        for (const key of union) entries.get(key)?.markets.add(m.ticker)
      }
    }
    const bySeries = new Map<string, string[]>()
    for (const e of entries.values()) for (const s of e.series) bySeries.set(s, [...(bySeries.get(s) ?? []), e.key])
    this.entries = entries
    this.byTicker = byTicker
    this.bySeriesMap = bySeries
    this.buildAliases()
    this.memo.clear()
  }

  private buildAliases() {
    type Candidate = { text: string; curated: boolean; first?: string }
    const candidates = new Map<string, Candidate[]>()
    for (const e of this.entries.values()) {
      const kind = e.key.split(":")[0]
      const list: Candidate[] = [...e.curated].map((text) => ({ text, curated: true }))
      for (const h of e.harvested) if (distinctiveName(h, kind)) list.push({ text: h, curated: false })
      if (kind === "person") {
        for (const name of [e.label, ...e.harvested]) {
          const last = lastName(name)
          if (last && distinctiveLastName(last) && !e.curated.size) list.push({ text: last, curated: false, first: tokenize(name)[0]?.toLowerCase() })
        }
      }
      candidates.set(e.key, list)
    }
    // Who claims each alias, by its comparison key.
    const claims = new Map<string, { curated: Set<string>; other: Set<string> }>()
    for (const [entity, list] of candidates) {
      for (const c of list) {
        const k = aliasKey(c.text)
        if (!k) continue
        const claim = claims.get(k) ?? { curated: new Set(), other: new Set() }
        ;(c.curated ? claim.curated : claim.other).add(entity)
        claims.set(k, claim)
      }
    }
    const finalAliases = new Map<string, string[]>()
    const byFirst = new Map<string, Alias[]>()
    for (const [entity, list] of candidates) {
      const kept: string[] = []
      const keys = new Set<string>()
      for (const c of list) {
        const k = aliasKey(c.text)
        if (!k || keys.has(k)) continue
        const claim = claims.get(k)!
        // A table's alias wins over a harvested one; two claims of the same kind cancel out.
        const owner = claim.curated.size === 1 ? [...claim.curated][0] : claim.curated.size === 0 && claim.other.size === 1 ? [...claim.other][0] : null
        if (owner !== entity) continue
        keys.add(k)
        kept.push(c.text)
        const tokens = tokenize(c.text)
        const alias: Alias = {
          text: c.text,
          tokens,
          lower: tokens.map((x) => x.toLowerCase()),
          ci: c.text === c.text.toLowerCase(),
          entity,
          ...(c.first ? { first: c.first } : {}),
          ...(entity.startsWith("city:") ? { context: WEATHER_CONTEXT } : {}),
        }
        const first = alias.lower[0]
        byFirst.set(first, [...(byFirst.get(first) ?? []), alias])
      }
      finalAliases.set(entity, kept)
    }
    // Longest aliases first, so "New York Rangers" wins over a shorter overlapping one.
    for (const list of byFirst.values()) list.sort((a, b) => b.tokens.length - a.tokens.length)
    this.finalAliases = finalAliases
    this.byFirst = byFirst
  }

  /** Names to spot in news text ("Kansas City Chiefs", "Chiefs", "KC Chiefs"). */
  aliases(entity: string): string[] {
    return this.finalAliases.get(entity) ?? []
  }

  /** A readable name for the entity ("Kansas City Chiefs", "Jensen Huang"), or null when unknown. */
  label(entity: string): string | null {
    return this.entries.get(entity)?.label ?? null
  }

  /** Tickers naming the entity. */
  marketsOf(entity: string): string[] {
    return [...(this.entries.get(entity)?.markets ?? [])]
  }

  entitiesOfTicker(ticker: string): string[] {
    return this.byTicker.get(ticker) ?? []
  }

  /** Entities named by the markets of a series (e.g. the films of KXRT). */
  bySeries(series: string): string[] {
    return this.bySeriesMap.get(series) ?? []
  }

  all(): string[] {
    return [...this.entries.keys()]
  }

  get size() {
    return this.entries.size
  }

  /** The entities a text names, in the order they first appear. */
  find(text: string): string[] {
    const cached = this.memo.get(text)
    if (cached) return cached
    const tokens = tokenize(text)
    const lower = tokens.map((t) => t.toLowerCase())
    const upper = tokens.map((t) => /\p{L}/u.test(t) && t === t.toUpperCase() && t.length > 1)
    const out: string[] = []
    const seen = new Set<string>()
    for (let i = 0; i < tokens.length; i++) {
      const list = this.byFirst.get(lower[i])
      if (!list) continue
      for (const a of list) {
        if (seen.has(a.entity) || i + a.tokens.length > tokens.length) continue
        let ok = true
        for (let j = 0; j < a.tokens.length && ok; j++) {
          const t = tokens[i + j]
          ok = t === a.tokens[j] || ((a.ci || upper[i + j]) && lower[i + j] === a.lower[j])
        }
        // "Denis Villeneuve" is someone else than the tracked Xavier Villeneuve.
        if (ok && a.first && i > 0 && lower[i - 1] !== a.first && COMMON_FIRST_NAMES.has(lower[i - 1]) && /^\p{Lu}/u.test(tokens[i - 1])) ok = false
        if (ok && a.context && !a.context.test(text)) ok = false
        if (ok) {
          seen.add(a.entity)
          out.push(a.entity)
        }
      }
    }
    if (this.memo.size > 256) this.memo.delete(this.memo.keys().next().value!)
    this.memo.set(text, out)
    return out
  }

  /** Whether a text names the entity (any of its aliases, as whole words). */
  mentions(entity: string, text: string): boolean {
    return this.find(text).includes(entity)
  }
}
