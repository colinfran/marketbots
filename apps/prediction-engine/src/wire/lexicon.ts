import type { WireCategory } from "@mb/prediction-core/wire"
import { makeLexicon } from "@mb/wire/lexicon"
import type { EntityIndex } from "./entities"
import type { Lexicon } from "./types"

/**
 * The prediction bot's language rules for the news engine: which entities a headline names (the
 * EntityIndex's aliases, as whole words), what kind of event it reports, and which way it probably
 * cuts. Deterministic and deliberately simple: the agent judges what an item means for a market,
 * these rules only route and rank it. The shared skeleton (@mb/wire/lexicon) takes the polarity
 * vote and the category fallback.
 *
 * Categories are tested in order, first match wins, so the most specific come first: "ruled out"
 * is an injury before it is a ruling, "wins the primary" an election result before a game result.
 */

const RULES: [WireCategory, RegExp][] = [
  ["line_move", /\b(line (moves?|movement|shift)|odds (shift|shorten|lengthen)\w*|spread (moves?|shifts?)|now (a )?(\d+(\.\d)?-point )?favou?rites?|betting favou?rite)\b/i],
  [
    "election_result",
    /\b(wins? (the )?(\w+ )?(election|primary|runoff|race|nomination|seat|caucus(es)?|mayoral race|governorship)|projected (winner|to win)|(race|election) (is )?called|concede[sd]?|declared (the )?winner|re-?elected|elected (as )?(president|governor|mayor|senator|prime minister|speaker|chancellor)|election results?|exit polls?|wins? (a )?(majority|landslide)|sworn in|drops? out of (the )?(\w+ )?(race|primary)|withdraws? from (the )?(\w+ )?(race|primary)|(suspends?|ends?) (his|her|their) (presidential )?campaign)\b/i,
  ],
  [
    "injury",
    /\b(injur(y|ies|ed)|rul(e|es|ed) out|out for (the )?(season|year|game|week)|season-ending|questionable|doubtful|day-to-day|(placed|lands?|goes|put) on (the )?(ir|injured reserve|il|injured list)|concussion( protocol)?|torn (acl|achilles|mcl|meniscus|labrum)|(ankle|knee|hamstring|groin|shoulder|calf|foot|back|wrist|hip|elbow|quad) (injury|sprain|strain|soreness|issue)|sprain(ed)?|fracture[d]?|surgery|(limited|did not|didn't) practice|limited in (\w+'s )?practice|limited participant|dnp|won't play|will not play|to miss|will miss|sidelined|game-time decision|illness)\b/i,
  ],
  ["suspension", /\b(suspend(ed|s)?|suspension|banned|ban(ned)? for|ejected|disqualified)\b/i],
  [
    "legal_ruling",
    /\b(supreme court|scotus|court (rules?|ruled|blocks?|strikes?|upholds?|sides)|appeals court|federal judge|judge (blocks?|orders?|rules?|ruled|dismisse[sd]|halts?)|injunction|verdict|indict(ed|ment)|convicted|acquitted|sentenced|charged with|pleads? (guilty|not guilty)|overturn(s|ed)|struck down|uph(o|e)ld|ruled (that|in favou?r|against|unconstitutional)|lawsuit dismissed|grand jury)\b/i,
  ],
  ["coaching_change", /\b(fire[ds]|sacked|parts? ways with|(head )?coach(ing)? (search|vacancy|change|hire|hired)|hires? .{0,40}\b(coach|manager|coordinator)|names? .{0,30}\b(head coach|manager|coordinator)|interim (head )?(coach|manager)|steps? down as (head )?(coach|manager))\b/i],
  [
    "trade_signing",
    /\b(trade[ds]? (to|for)|traded|acquires?|acquired|sign(s|ed|ing)? (a |an )?(\d+-year )?(contract|deal|extension)|re-sign(s|ed)?|agree(s|d)? to (terms|a deal)|waive[ds]?|released by|claimed off waivers|free agen(t|cy)|transfer( fee| window)?|loan (move|deal)|joins? .{0,30}\bon loan|commit(s|ted) to|enters? (the )?transfer portal)\b/i,
  ],
  [
    "lineup",
    /\b(starting lineup|lineups?|(will|to) start (at|in|on|for)|(names?|named) .{0,40}\bstarter|starting (qb|quarterback|pitcher|goalie|goaltender|xi)|benched|depth chart|scratch(ed)?|inactives?|probable|activated|cleared to (play|return)|returns? (to|from) (practice|injury|the lineup)|expected to play|will play|available (to play|for)|full practice|practic(ed|es) fully|full participant)\b/i,
  ],
  [
    "game_result",
    /\b(final score|beat(s)? .{1,40}\d+-\d+|defeat(s|ed)|edges?|edged|rout(s|ed)|blow(s|n)? out|wins? \d+-\d+|\d+-\d+ (win|loss|victory|defeat)|rall(y|ies|ied) (past|to beat)|clinch(es|ed)|eliminat(ed|es)|advances? to|knocked out|upset(s)?|sweeps?|shut ?out|walk-?off|in overtime|draw(s)? with|held to a draw)\b/i,
  ],
  [
    "poll",
    /\b(polls?|polling|survey (shows|finds)|approval (rating|average)|favou?rability|leads? by \d+( points?)?|\d+ points? (ahead|behind)|margin of error|head-to-head (matchup|poll)|primary average)\b/i,
  ],
  [
    "macro_release",
    /\b(cpi|consumer price index|inflation (data|report|rate|rose|fell|accelerat\w+|cool\w+)|jobs report|nonfarm|payrolls|unemployment rate|jobless claims|fomc|rate (cut|hike|decision)|fed (cuts|hikes|holds|raises|lowers|leaves)|federal reserve (cuts|raises|holds)|pce|gdp|retail sales|ppi|mortgage rates?|gas prices?|gasoline prices?|diesel prices?)\b/i,
  ],
  [
    "policy_statement",
    /\b(executive orders?|signs? (a |an |the )?(bill|law|order|proclamation)|veto(es|ed)?|pardon(s|ed)?|commut(es|ed)|announces? (new )?(policy|plan|tariffs?|sanctions|ban)|imposes? (tariffs?|sanctions)|sanctions? (on|against)|tariffs? (on|against)|white house (says|said|announces?)|press secretary|nominat(es|ed) .{0,40}\b(secretary|judge|ambassador|director|chair)|resigns?|resignation|steps? down|fired as)\b/i,
  ],
  [
    "weather_alert",
    /\b(winter storm|blizzard|ice storm|(heat|wind|freeze|frost|flood|fire weather|winter weather|winter storm|wind chill|tornado|tropical storm|hurricane|storm surge|severe thunderstorm|dense fog|red flag) (advisory|warning|watch)|excessive heat|extreme cold|flash flood|tornado|hurricane|tropical storm|tropical depression|landfall|heat wave|cold snap|arctic blast|nor'?easter|atmospheric river)\b/i,
  ],
  [
    "forecast_change",
    /\b(forecast (high|low|shift|change|update)|forecast(ed)? to (reach|hit|fall|rise|drop|climb)|warmer than (expected|forecast)|colder than (expected|forecast)|record (high|low|heat|cold|warmth)|temperatures? (to|will) (soar|plunge|drop|climb|rise|fall)|(rain|snow) (totals?|chances?|forecast))\b/i,
  ],
  [
    "award",
    /\b(wins? .{0,30}\b(award|trophy|prize)|awards?|mvp|heisman|cy young|rookie of the year|(player|coach|rookie) of the (month|week|year)|nominat(ed|ion|ions|ees?)|grammys?|oscars?|emmys?|golden globes?|game of the year|person of the year|finalists?|all-star (selection|starters?|roster))\b/i,
  ],
  ["launch", /\b(launch(es|ed|ing)?|lift(s|ed)? ?off|liftoff|scrub(bed|s)?|starship|falcon 9|falcon heavy|new glenn|vulcan|rocket|spacecraft|booster|orbit(al)?|splashdown|release[sd]? (a |its )?(new )?(model|version)|unveil(s|ed)?|rolls? out|debuts?)\b/i],
  [
    "entertainment",
    /\b(box office|opening weekend|rotten tomatoes|tomatometer|critics|reviews?|trailer|premiere[sd]?|release date|billboard|hot 100|billboard 200|no\. ?1 (song|album|single)|tops? the charts?|chart(s|ed)?|streaming|netflix|top 10|album|single|tour|concert|setlist|halftime show|sequel|season \d+|renewed|cancell?ed|casting|cast as|to star|box-office)\b/i,
  ],
]

const NEGATIVE =
  /\b(injur\w*|rul(e|es|ed) out|out for|doubtful|questionable|suspend\w*|los(es|t|ing)|defeat(ed)?|miss(es|ed)?|cancel\w*|delay\w*|postpone\w*|scrub\w*|fail(s|ed|ure)?|drops? out|withdraw\w*|resign\w*|fired|indicted|convicted|blocked|struck down|trails?|falls?|fell|slump\w*|worst|panned|flop\w*|downgrade\w*|concede[sd]?)\b/i
const POSITIVE =
  /\b(wins?|won|beat(s)?|clinch\w*|cleared|returns?|activated|approv\w*|upheld|sign(s|ed)|success(ful)?|record high|leads?|surg\w*|tops|rall(y|ies|ied)|acclaim\w*|certified fresh|upgrade\w*|elected|advances?)\b/i

/** News that matters to every holding whatever its entities: the Fed, national elections and government. */
const MARKET_WIDE =
  /\b(federal reserve|fomc|rate (cut|hike|decision)|jobs report|nonfarm payrolls|cpi report|government shutdown|presidential election|declares? (war|a national emergency)|martial law|impeach(ed|ment) (of the president|trump)|invoke[sd]? the 25th amendment|trump (dies|hospitali[sz]ed))\b/i
const MARKET_CATEGORIES = new Set<WireCategory>(["macro_release"])

/** A base severity that depends on the wording: a definitive injury or result is louder than a maybe. */
const baseSeverity = (text: string, category: WireCategory): number | undefined => {
  if (category === "injury") {
    if (/\b(rul(e|es|ed) out|out for (the )?season|season-ending|torn|surgery|(placed|lands?|goes|put) on (the )?(ir|injured reserve|il|injured list)|will miss|won't play|will not play)\b/i.test(text)) return 90
    if (/\b(questionable|doubtful|limited|day-to-day|game-time decision|did not practice|didn't practice|dnp)\b/i.test(text)) return 65
  }
  if (category === "election_result" && /\b(project(s|ed)|called|concede[sd]?|declared (the )?winner)\b/i.test(text)) return 90
  if (category === "legal_ruling" && /\b(supreme court|scotus)\b/i.test(text)) return 80
  if (category === "lineup" && /\b(probable|expected to play)\b/i.test(text)) return 50
  return undefined
}

/**
 * The lexicon for an entity index: `tag` returns the given entities a text names, in the order the
 * text names them; the rest is the shared skeleton's.
 */
export const predictionLexicon = (index: EntityIndex): Lexicon => {
  const base = makeLexicon<WireCategory>({
    matcher: (entity) => (text) => index.mentions(entity, text),
    categories: RULES,
    negative: NEGATIVE,
    positive: POSITIVE,
    marketWide: (text, category) => MARKET_CATEGORIES.has(category) || MARKET_WIDE.test(text),
    volumeAnomalyPoints: 5,
    baseSeverity,
  })
  // The skeleton tries every symbol's matcher on every text; the index finds them all in one pass.
  const sets = new WeakMap<readonly string[], Set<string>>()
  return {
    ...base,
    tag: (text, symbols) => {
      let set = sets.get(symbols)
      if (!set) {
        set = new Set(symbols)
        sets.set(symbols, set)
      }
      return index.find(text).filter((e) => set.has(e))
    },
  }
}
