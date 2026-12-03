import { describe, expect, it } from "vitest"
import { asPerson, cityEntity, distinctiveName, entitiesOf, EntityIndex, lastName, mentionsOf, sportGroup, tokenize, type EntityInput } from "../../src/wire/entities"
import { market, MARKETS } from "./markets"

const of = (ticker: string) => entitiesOf(market(ticker))

const indexOf = (markets: EntityInput[] = MARKETS) => {
  const index = new EntityIndex()
  index.setMarkets(markets)
  return index
}

describe("entitiesOf on real Kalshi markets", () => {
  it("finds both teams of a major-league game from Kalshi's own names, in every market of the game", () => {
    expect(of("KXNFLGAME-26DEC03KCLAR-KC")).toEqual(["team:nfl:kc", "team:nfl:lar"])
    expect(of("KXNFLSPREAD-26DEC03KCLAR-LAR8")).toEqual(["team:nfl:kc", "team:nfl:lar"])
    expect(of("KXNBAGAME-26DEC06LACMIN-LAC")).toEqual(["team:nba:lac", "team:nba:min"])
    expect(of("KXNHLGAME-26DEC09SJLA-LA")).toEqual(["team:nhl:lak", "team:nhl:sjs"])
  })

  it("names the player of a prop and the teams of the game, not a team inside the player's name", () => {
    expect(of("KXNFLFIRSTTD-26DEC03KCLAR-LARTHIGBEE89")).toEqual(["team:nfl:kc", "team:nfl:lar", "person:tyler-higbee"])
    // Darnell Washington plays in Houston at Pittsburgh: "Washington" is also an NFL team.
    expect(of("KXNFLRECYDS-26DEC06HOUPIT-PITDWASHINGTON80-60")).toEqual(expect.arrayContaining(["team:nfl:hou", "team:nfl:pit", "person:darnell-washington"]))
    expect(of("KXNFLNEXTTEAM-27JDOBBINS27-WAS")).toEqual(["team:nfl:was", "person:j-k-dobbins"])
    expect(of("KXNBAPOTM-MAR27WEST-ZWILLIAMSON1")).toEqual(["person:zion-williamson"])
  })

  it("keys college, soccer and esports teams by name, from both sides of the rules' matchup", () => {
    expect(of("KXNCAAMBGAME-26DEC06VANCAL-VAN")).toEqual(["team:ncaa:vanderbilt", "team:ncaa:california"])
    expect(of("KXNCAAFSPREAD-26DEC04UTAHTTU-UTAH8")).toEqual(["team:ncaa:texas-tech", "team:ncaa:utah"])
    expect(of("KXEPLGAME-26DEC14HULTOT-TIE")).toEqual(["team:soccer:hull-city", "team:soccer:tottenham"])
    expect(of("KXCS2GAME-26DEC042000DTNWIT-WIT")).toEqual(["team:esports:detonate", "team:esports:without-a-roof"])
  })

  it("names the players of individual sports", () => {
    expect(of("KXATPCHALLENGERMATCH-26DEC03NEFSOT-SOT")).toEqual(["person:matias-soto"])
    expect(of("KXUFCFIGHT-26DEC05DANBRY-DAN")).toEqual(["person:anvarbek-daniyalbekov", "person:robert-bryczek"])
    expect(of("KXPGATOUR-HEWC26-MBRE")).toEqual(["person:michael-brennan"])
    expect(of("KXF1RACE-ABUD26-VER")).toEqual(["person:max-verstappen"])
    // Chess pairings write "Xu, Zhihang".
    expect(of("KXCHESSTOURNAMENT-26GHBA-ZXU")).toEqual(["person:zhihang-xu"])
  })

  it("finds people in political questions, including Trump as 'the President'", () => {
    expect(of("KXLUTNICKOUT-26SEP-27MAR01")).toEqual(["person:howard-lutnick"])
    expect(of("KXSCHUMERBACKERS-27JAN03-ASCH")).toEqual(["person:chuck-schumer", "person:adam-schiff"])
    expect(of("KXTRUMPHUANGMEET-27JAN01-27APR01")).toEqual(["person:donald-trump", "person:jensen-huang"])
    expect(of("KXAPRPOTUS-26DEC04-38.6")).toEqual(["person:donald-trump"])
    expect(of("KXPRESNOMD-28-DLEM")).toEqual(["person:don-lemon"])
    expect(of("KXFEIJOOPM-27APR01-MAR01")).toEqual(["person:alberto-nunez-feijoo", "topic:spain"])
  })

  it("maps weather markets to their settlement city by station, whatever the title says", () => {
    expect(of("KXHIGHDEN-26DEC03-T48")).toEqual(["city:den"])
    expect(of("KXHIGHNY-26DEC03-T61")).toEqual(["city:nyc"])
    expect(of("KXLOWTCHI-26DEC03-T47")).toEqual(["city:chi"])
    expect(of("KXRAIN-26DEC03-WPB")).toEqual(["city:pbi"])
    expect(of("KXRAINNYCM-26DEC-7")).toEqual(["city:nyc"])
  })

  it("finds assets, organizations and topics by series and title", () => {
    expect(of("KXBTCD-26DEC0317-T69249.99")).toEqual(["asset:btc"])
    expect(of("KXINXU-26DEC03H1600-T7544.9999")).toEqual(["asset:spx"])
    expect(of("KXWTI-26DEC0414-T93.99")).toEqual(["asset:wti"])
    expect(of("KXAAAGASW-26DEC07-3.6600")).toEqual(["topic:gas-prices"])
    expect(of("KXHORMUZWEEKLY-26DEC06-T18")).toEqual(["topic:hormuz"])
    expect(of("KXEBOLACOUNTRY-JAN28-ZAMB")).toEqual(["topic:ebola"])
    expect(of("KXCLAUDE-OPUS56-26DEC25")).toEqual(["org:anthropic"])
    expect(of("KXULTA-26DECSTORES-1670")).toEqual(["org:ulta-beauty"])
  })

  it("treats entertainment charts' subjects as works, and speakers of mention markets as people", () => {
    expect(of("KXRT-ZER-40")).toEqual(["topic:zero-a-d-the-birth-of-christ"])
    expect(of("KXNETFLIXRANKSHOW-26DEC07-PRI")).toEqual(["org:netflix", "topic:pride-and-prejudice-season-1"])
    expect(of("KXOSCARACTR-27-JEO")).toEqual(["topic:oscars", "person:jeon-do-yeon"])
    // The sub-title is the word to be said, not a person.
    expect(of("KXJENSENMENTION-26DEC03-TSMC")).toEqual(["person:jensen-huang"])
    expect(of("KXEARNINGSMENTIONNVDA-27FEB24-WHIT")).toEqual(["org:nvidia"])
  })

  it("gives every test market at least one entity", () => {
    expect(MARKETS.filter((m) => entitiesOf(m).length === 0).map((m) => m.ticker)).toEqual([])
  })

  it("keeps alias candidates: tables' names as curated, the market's own as harvested", () => {
    const kc = mentionsOf(market("KXNFLGAME-26DEC03KCLAR-KC")).find((x) => x.key === "team:nfl:kc")!
    expect(kc.label).toBe("Kansas City Chiefs")
    expect(kc.curated).toContain("Chiefs")
    const van = mentionsOf(market("KXNCAAMBGAME-26DEC06VANCAL-VAN")).find((x) => x.key === "team:ncaa:vanderbilt")!
    expect(van.harvested).toEqual(["Vanderbilt"])
    expect(van.curated).toContain("Commodores")
  })
})

describe("name helpers", () => {
  it("recognizes people's names and rejects offices, places, works and abbreviations", () => {
    expect(asPerson("Howard Lutnick")).toBe("Howard Lutnick")
    expect(asPerson("J.K. Dobbins'")).toBe("J.K. Dobbins")
    expect(asPerson("Xu, Zhihang")).toBe("Zhihang Xu")
    expect(asPerson("Isaac TeSlaa: 70+")).toBeNull()
    expect(asPerson("Isaac TeSlaa")).toBe("Isaac TeSlaa")
    expect(asPerson("Chris Van Hollen")).toBe("Chris Van Hollen")
    for (const not of ["White House", "Commerce Secretary", "Truth Social", "Kansas City", "Los Angeles R", "GTA VI Online", "I Play Rocky", "Before Jan 1, 2027", "Republican Party", "Strait of Hormuz"]) expect(asPerson(not)).toBeNull()
  })

  it("takes last names, and only distinctive ones become aliases", () => {
    expect(lastName("Patrick Mahomes")).toBe("Mahomes")
    expect(lastName("Chris Van Hollen")).toBe("Van Hollen")
    expect(lastName("Joe Milton III")).toBe("Milton")
    expect(distinctiveName("Vanderbilt", "team")).toBe(true)
    expect(distinctiveName("Texas", "team")).toBe(false)
    expect(distinctiveName("New York", "team")).toBe(false)
    expect(distinctiveName("Rush", "team")).toBe(false)
    expect(distinctiveName("Bradley", "team")).toBe(false)
    expect(distinctiveName("Warframe", "topic")).toBe(false)
  })

  it("tokenizes without accents or punctuation", () => {
    expect(tokenize("Ocasio-Cortez, Feijóo & S&P 500")).toEqual(["Ocasio", "Cortez", "Feijoo", "S", "P", "500"])
  })

  it("maps cities by station first, then by name, else by the name itself", () => {
    expect(cityEntity("Chicago Metro Area", null)?.key).toBe("city:chi")
    expect(cityEntity(null, "CLIMDW")?.key).toBe("city:chi")
    expect(cityEntity("Newark, NJ", null)?.key).toBe("city:ewr")
    expect(cityEntity("Great Falls, MT", "KGTF")?.key).toBe("city:gtf")
    expect(cityEntity("Boise", null)).toEqual({ key: "city:boise", label: "Boise", aliases: [] })
  })

  it("sorts sports into leagues and groups", () => {
    expect(sportGroup({ series_ticker: "KXNFLGAME", tags: ["Football"] })).toEqual({ pro: "nfl", group: "nfl", individual: false })
    expect(sportGroup({ series_ticker: "KXNCAAMBGAME", tags: ["Basketball"] })).toEqual({ pro: null, group: "ncaa", individual: false })
    expect(sportGroup({ series_ticker: "KXEPLGAME", tags: ["Soccer"] })).toEqual({ pro: null, group: "soccer", individual: false })
    expect(sportGroup({ series_ticker: "KXPGAHOLESCORE", tags: [] }).individual).toBe(true)
    expect(sportGroup({ series_ticker: "KXKBLGAME", tags: ["Basketball"] })).toEqual({ pro: null, group: "basketball", individual: false })
  })
})

describe("EntityIndex", () => {
  it("lists entities, their markets and aliases", () => {
    const index = indexOf()
    expect(index.aliases("team:nfl:kc")).toEqual(["Kansas City Chiefs", "KC Chiefs", "Chiefs"])
    expect(index.label("team:nfl:kc")).toBe("Kansas City Chiefs")
    expect(index.marketsOf("team:nfl:kc").sort()).toEqual(["KXNFLFIRSTTD-26DEC03KCLAR-LARTHIGBEE89", "KXNFLGAME-26DEC03KCLAR-KC", "KXNFLGAME-26DEC03KCLAR-LAR", "KXNFLSPREAD-26DEC03KCLAR-LAR8"])
    expect(index.aliases("person:donald-trump")).toEqual(["Donald Trump", "Trump", "President Trump"])
    expect(index.aliases("person:max-verstappen")).toEqual(["Max Verstappen", "Verstappen"])
    expect(index.aliases("city:nyc")).toEqual(["New York City", "NYC", "Central Park"])
    expect(index.bySeries("KXRT").sort()).toEqual(["topic:violent-night-2", "topic:zero-a-d-the-birth-of-christ"])
    expect(index.all()).toContain("asset:btc")
    expect(index.size).toBe(index.all().length)
  })

  it("gives the markets of a head-to-head match each other's players", () => {
    const index = indexOf()
    expect(index.entitiesOfTicker("KXATPCHALLENGERMATCH-26DEC03NEFSOT-SOT").sort()).toEqual(["person:axel-nefve", "person:matias-soto"])
    expect(index.marketsOf("person:axel-nefve").sort()).toEqual(["KXATPCHALLENGERMATCH-26DEC03NEFSOT-NEF", "KXATPCHALLENGERMATCH-26DEC03NEFSOT-SOT"])
    // A golf tournament's field is not a match.
    expect(index.entitiesOfTicker("KXPGATOUR-HEWC26-MBRE")).toEqual(["person:michael-brennan"])
  })

  it("finds entities in real headlines, in the order they appear", () => {
    const index = indexOf()
    expect(index.find("Chiefs QB Patrick Mahomes questionable vs. Rams")).toEqual(["team:nfl:kc", "team:nfl:lar"])
    expect(index.find("Hyland hits winning jumper as Timberwolves rally past Clippers 124-122")).toEqual(["team:nba:min", "team:nba:lac"])
    expect(index.find("Sen. Elizabeth Warren speaks on Nvidia and Jensen Huang ahead of hearing")).toEqual(["org:nvidia", "person:jensen-huang"])
    expect(index.find("Second Epstein transparency bill heads to Trump after a unanimous Senate vote")).toEqual(["person:donald-trump"])
    expect(index.find("BREAKING: TRUMP SAYS HE WILL MEET JENSEN HUANG")).toEqual(["person:donald-trump", "person:jensen-huang"])
    expect(index.find("Verstappen takes pole in Abu Dhabi")).toEqual(["person:max-verstappen"])
    expect(index.find("Gas prices fall for a third week")).toEqual(["topic:gas-prices"])
  })

  it("never matches an alias two entities share, or a common word, or a name inside another word", () => {
    const index = indexOf()
    // "Washington" is a state, a city and a team: only "Washington Commanders" or "Commanders" tag the team.
    expect(index.find("Washington lawmakers return for the session")).toEqual([])
    expect(index.find("Trumpism and its discontents")).toEqual([])
    expect(index.find("Detonate the myths about rush hour")).toEqual([])
  })

  it("drops a nickname two teams share, even when only one of them has markets", () => {
    const index = new EntityIndex()
    index.setMarkets([market("KXNFLGAME-26DEC03KCLAR-KC")])
    // The Giants of New York (NFL) and San Francisco (MLB) share it; neither gets it.
    const nyg: EntityInput = { ...market("KXNFLGAME-26DEC03KCLAR-KC"), ticker: "KXNFLGAME-X-NYG", event_ticker: "KXNFLGAME-X", title: "New York G wins", yes_sub_title: "New York G", no_sub_title: "New York G", rules: "If New York G wins the New York G vs Dallas Pro Football game" }
    index.setMarkets([nyg])
    expect(index.aliases("team:nfl:nyg")).toEqual(["New York Giants", "NY Giants"])
  })

  it("only matches a city's name in a weather story", () => {
    const index = indexOf()
    expect(index.find("Denver braces for up to 6 inches of snow")).toEqual(["city:den"])
    expect(index.find("Denver Broncos clinch a playoff spot")).toEqual([])
  })

  it("tells a tracked person's last name from someone else's with a different first name", () => {
    const index = new EntityIndex()
    const prop: EntityInput = { ...market("KXNFLFIRSTTD-26DEC03KCLAR-LARTHIGBEE89") }
    index.setMarkets([prop])
    expect(index.find("Higbee scores twice as Rams roll")).toEqual(["person:tyler-higbee", "team:nfl:lar"])
    expect(index.find("Fans cheer as Michael Higbee wins the local marathon")).toEqual([])
  })

  it("forgets markets that left the universe and rebuilds quickly from its cache", () => {
    const index = indexOf()
    index.setMarkets(MARKETS.filter((m) => !m.ticker.startsWith("KXNFL")))
    expect(index.marketsOf("team:nfl:kc")).toEqual([])
    expect(index.find("Chiefs win")).toEqual([])
    expect(index.mentions("person:donald-trump", "Trump signs the bill")).toBe(true)
  })
})
