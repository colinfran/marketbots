/**
 * Teams by league, hand-written. Kalshi names a professional team by its city, with a letter when a
 * city has two ("Los Angeles R", "New York G"); news names it by nickname ("Rams", "Giants"). Each
 * row is `code | Kalshi's names | news names`:
 *
 *   - the code becomes the entity key (`team:nfl:lar`);
 *   - Kalshi's names are looked for in a market's own text, within its league only;
 *   - the news names are the aliases the lexicon spots in headlines. A nickname that is an everyday
 *     word our feeds use in other senses ("Heat", "Thunder", "Hurricanes", "Senators", "Bills") is
 *     left out on purpose: those teams are spotted by their full name only. A nickname two teams
 *     share ("Giants", "Panthers", "Kings") is listed for both and the index drops it from both.
 *
 * MLB and MLS short names follow Kalshi's pattern for the other leagues (their markets were off-season
 * on 2026-12-02); a name that doesn't match falls back to the market's own text (../entities.ts).
 *
 * College programs and soccer clubs are keyed by name (`team:ncaa:<slug>`, `team:soccer:<slug>`),
 * since Kalshi lists hundreds; the rows below only add the nicknames news uses for the best-known ones.
 */

export const PRO_LEAGUES = ["nfl", "nba", "nhl", "mlb", "mls", "wnba"] as const
export type ProLeague = (typeof PRO_LEAGUES)[number]

export type TeamRow = { code: string; kalshi: string[]; names: string[] }

const table = (rows: string): TeamRow[] =>
  rows
    .trim()
    .split("\n")
    .map((line) => {
      const [code, kalshi, names] = line.split("|").map((s) => s.trim())
      const list = (s: string) =>
        s
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      return { code: code.toLowerCase(), kalshi: list(kalshi), names: list(names) }
    })

export const PRO_TEAMS: Record<ProLeague, TeamRow[]> = {
  nfl: table(`
    ARI | Arizona | Arizona Cardinals, Cardinals
    ATL | Atlanta | Atlanta Falcons, Falcons
    BAL | Baltimore | Baltimore Ravens, Ravens
    BUF | Buffalo | Buffalo Bills
    CAR | Carolina | Carolina Panthers, Panthers
    CHI | Chicago | Chicago Bears, Bears
    CIN | Cincinnati | Cincinnati Bengals, Bengals
    CLE | Cleveland | Cleveland Browns, Browns
    DAL | Dallas | Dallas Cowboys, Cowboys
    DEN | Denver | Denver Broncos, Broncos
    DET | Detroit | Detroit Lions, Lions
    GB | Green Bay | Green Bay Packers, Packers
    HOU | Houston | Houston Texans
    IND | Indianapolis | Indianapolis Colts, Colts
    JAX | Jacksonville | Jacksonville Jaguars, Jaguars
    KC | Kansas City | Kansas City Chiefs, KC Chiefs, Chiefs
    LV | Las Vegas | Las Vegas Raiders, Raiders
    LAC | Los Angeles C | Los Angeles Chargers, LA Chargers, Chargers
    LAR | Los Angeles R | Los Angeles Rams, LA Rams, Rams
    MIA | Miami | Miami Dolphins, Dolphins
    MIN | Minnesota | Minnesota Vikings, Vikings
    NE | New England | New England Patriots, Patriots, Pats
    NO | New Orleans | New Orleans Saints, Saints
    NYG | New York G | New York Giants, NY Giants, Giants
    NYJ | New York J | New York Jets, NY Jets, Jets
    PHI | Philadelphia | Philadelphia Eagles, Eagles
    PIT | Pittsburgh | Pittsburgh Steelers, Steelers
    SF | San Francisco | San Francisco 49ers, 49ers, Niners
    SEA | Seattle | Seattle Seahawks, Seahawks
    TB | Tampa Bay | Tampa Bay Buccaneers, Buccaneers, Bucs
    TEN | Tennessee | Tennessee Titans, Titans
    WAS | Washington | Washington Commanders, Commanders
  `),
  nba: table(`
    ATL | Atlanta | Atlanta Hawks, Hawks
    BOS | Boston | Boston Celtics, Celtics
    BKN | Brooklyn | Brooklyn Nets, Nets
    CHA | Charlotte | Charlotte Hornets, Hornets
    CHI | Chicago | Chicago Bulls, Bulls
    CLE | Cleveland | Cleveland Cavaliers, Cavs
    DAL | Dallas | Dallas Mavericks, Mavericks, Mavs
    DEN | Denver | Denver Nuggets, Nuggets
    DET | Detroit | Detroit Pistons, Pistons
    GSW | Golden State | Golden State Warriors, Warriors
    HOU | Houston | Houston Rockets
    IND | Indiana | Indiana Pacers, Pacers
    LAC | Los Angeles C | Los Angeles Clippers, LA Clippers, Clippers
    LAL | Los Angeles L | Los Angeles Lakers, LA Lakers, Lakers
    MEM | Memphis | Memphis Grizzlies, Grizzlies
    MIA | Miami | Miami Heat
    MIL | Milwaukee | Milwaukee Bucks, Bucks
    MIN | Minnesota | Minnesota Timberwolves, Timberwolves
    NOP | New Orleans | New Orleans Pelicans, Pelicans
    NYK | New York | New York Knicks, Knicks
    OKC | Oklahoma City | Oklahoma City Thunder
    ORL | Orlando | Orlando Magic
    PHI | Philadelphia | Philadelphia 76ers, 76ers, Sixers
    PHX | Phoenix | Phoenix Suns
    POR | Portland | Portland Trail Blazers, Trail Blazers
    SAC | Sacramento | Sacramento Kings, Kings
    SAS | San Antonio | San Antonio Spurs, Spurs
    TOR | Toronto | Toronto Raptors, Raptors
    UTA | Utah | Utah Jazz
    WAS | Washington | Washington Wizards, Wizards
  `),
  nhl: table(`
    ANA | Anaheim | Anaheim Ducks, Ducks
    BOS | Boston | Boston Bruins, Bruins
    BUF | Buffalo | Buffalo Sabres, Sabres
    CGY | Calgary | Calgary Flames, Flames
    CAR | Carolina | Carolina Hurricanes
    CHI | Chicago | Chicago Blackhawks, Blackhawks
    COL | Colorado | Colorado Avalanche
    CBJ | Columbus | Columbus Blue Jackets, Blue Jackets
    DAL | Dallas | Dallas Stars
    DET | Detroit | Detroit Red Wings, Red Wings
    EDM | Edmonton | Edmonton Oilers, Oilers
    FLA | Florida | Florida Panthers, Panthers
    LAK | Los Angeles | Los Angeles Kings, LA Kings, Kings
    MIN | Minnesota | Minnesota Wild
    MTL | Montreal | Montreal Canadiens, Canadiens, Habs
    NSH | Nashville | Nashville Predators, Predators
    NJD | New Jersey | New Jersey Devils, Devils
    NYI | New York I | New York Islanders, Islanders
    NYR | New York R | New York Rangers, NY Rangers, Rangers
    OTT | Ottawa | Ottawa Senators
    PHI | Philadelphia | Philadelphia Flyers, Flyers
    PIT | Pittsburgh | Pittsburgh Penguins, Penguins
    SJS | San Jose | San Jose Sharks, Sharks
    SEA | Seattle | Seattle Kraken
    STL | St. Louis | St. Louis Blues, Blues
    TBL | Tampa Bay | Tampa Bay Lightning
    TOR | Toronto | Toronto Maple Leafs, Maple Leafs
    UTA | Utah | Utah Mammoth
    VAN | Vancouver | Vancouver Canucks, Canucks
    VGK | Vegas | Vegas Golden Knights, Golden Knights
    WSH | Washington | Washington Capitals
    WPG | Winnipeg | Winnipeg Jets, Jets
  `),
  mlb: table(`
    ARI | Arizona | Arizona Diamondbacks, Diamondbacks, D-backs
    ATH | Athletics, Sacramento A, Oakland | Athletics, Oakland Athletics
    ATL | Atlanta | Atlanta Braves, Braves
    BAL | Baltimore | Baltimore Orioles, Orioles
    BOS | Boston | Boston Red Sox, Red Sox
    CHC | Chicago C | Chicago Cubs, Cubs
    CWS | Chicago WS | Chicago White Sox, White Sox
    CIN | Cincinnati | Cincinnati Reds, Reds
    CLE | Cleveland | Cleveland Guardians
    COL | Colorado | Colorado Rockies
    DET | Detroit | Detroit Tigers
    HOU | Houston | Houston Astros, Astros
    KC | Kansas City | Kansas City Royals
    LAA | Los Angeles A | Los Angeles Angels, LA Angels
    LAD | Los Angeles D | Los Angeles Dodgers, LA Dodgers, Dodgers
    MIA | Miami | Miami Marlins, Marlins
    MIL | Milwaukee | Milwaukee Brewers, Brewers
    MIN | Minnesota | Minnesota Twins, Twins
    NYM | New York M | New York Mets, NY Mets, Mets
    NYY | New York Y | New York Yankees, NY Yankees, Yankees
    PHI | Philadelphia | Philadelphia Phillies, Phillies
    PIT | Pittsburgh | Pittsburgh Pirates
    SD | San Diego | San Diego Padres, Padres
    SF | San Francisco | San Francisco Giants, SF Giants, Giants
    SEA | Seattle | Seattle Mariners, Mariners
    STL | St. Louis | St. Louis Cardinals, Cardinals
    TB | Tampa Bay | Tampa Bay Rays, Rays
    TEX | Texas | Texas Rangers, Rangers
    TOR | Toronto | Toronto Blue Jays, Blue Jays
    WSH | Washington | Washington Nationals
  `),
  mls: table(`
    ATL | Atlanta | Atlanta United
    AUS | Austin | Austin FC
    CLT | Charlotte | Charlotte FC
    CHI | Chicago | Chicago Fire
    CIN | Cincinnati | FC Cincinnati
    COL | Colorado | Colorado Rapids
    CLB | Columbus | Columbus Crew
    DAL | Dallas | FC Dallas
    DC | DC United, D.C. United | D.C. United, DC United
    HOU | Houston | Houston Dynamo
    MIA | Inter Miami, Miami | Inter Miami
    LA | LA Galaxy, Los Angeles G | LA Galaxy
    LAFC | Los Angeles FC, LAFC | LAFC, Los Angeles FC
    MIN | Minnesota | Minnesota United
    MTL | Montreal | CF Montreal, CF Montréal
    NSH | Nashville | Nashville SC
    NE | New England | New England Revolution
    NYC | New York City, NYCFC | New York City FC, NYCFC
    NYRB | New York RB, New York Red Bulls | New York Red Bulls
    ORL | Orlando | Orlando City
    PHI | Philadelphia | Philadelphia Union
    POR | Portland | Portland Timbers
    RSL | Salt Lake, Real Salt Lake | Real Salt Lake
    SD | San Diego | San Diego FC
    SJ | San Jose | San Jose Earthquakes
    SEA | Seattle | Seattle Sounders, Sounders
    SKC | Kansas City, Sporting KC | Sporting Kansas City, Sporting KC
    STL | St. Louis | St. Louis City SC, St. Louis City
    TOR | Toronto | Toronto FC
    VAN | Vancouver | Vancouver Whitecaps
  `),
  wnba: table(`
    ATL | Atlanta | Atlanta Dream
    CHI | Chicago | Chicago Sky
    CON | Connecticut | Connecticut Sun
    DAL | Dallas | Dallas Wings
    GSV | Golden State | Golden State Valkyries, Valkyries
    IND | Indiana | Indiana Fever
    LV | Las Vegas | Las Vegas Aces
    LA | Los Angeles | Los Angeles Sparks
    MIN | Minnesota | Minnesota Lynx
    NY | New York | New York Liberty
    PHX | Phoenix | Phoenix Mercury
    SEA | Seattle | Seattle Storm
    WAS | Washington | Washington Mystics
  `),
}

/**
 * College programs: Kalshi's name (as its titles write it) → the names news uses. A Kalshi name that
 * is only a place ("Texas", "Miami") is never an alias by itself; these rows give the program's own.
 */
export const NCAA_NAMES: Record<string, string[]> = Object.fromEntries(
  `
    Alabama | Alabama Crimson Tide, Crimson Tide
    Georgia | Georgia Bulldogs
    Ohio St. | Ohio State, Ohio State Buckeyes, Buckeyes
    Michigan | Michigan Wolverines, Wolverines
    Texas | Texas Longhorns, Longhorns
    Notre Dame | Notre Dame, Fighting Irish
    Penn St. | Penn State, Nittany Lions
    Oregon | Oregon Ducks
    LSU | LSU, LSU Tigers
    Clemson | Clemson, Clemson Tigers
    Oklahoma | Oklahoma Sooners, Sooners
    Florida St. | Florida State, Florida State Seminoles, Seminoles
    Florida | Florida Gators, Gators
    Tennessee | Tennessee Volunteers, Volunteers
    Auburn | Auburn, Auburn Tigers
    Texas A&M | Texas A&M, Texas A&M Aggies
    Miami (FL) | Miami Hurricanes
    Miami | Miami Hurricanes
    USC | USC, USC Trojans
    UCLA | UCLA, UCLA Bruins
    Ole Miss | Ole Miss, Ole Miss Rebels
    Arkansas | Arkansas Razorbacks, Razorbacks
    South Carolina | South Carolina Gamecocks, Gamecocks
    Kentucky | Kentucky Wildcats
    Missouri | Missouri Tigers
    Wisconsin | Wisconsin Badgers, Badgers
    Iowa | Iowa Hawkeyes, Hawkeyes
    Nebraska | Nebraska Cornhuskers, Cornhuskers
    Utah | Utah Utes, Utes
    BYU | BYU, BYU Cougars
    Washington | Washington Huskies
    Indiana | Indiana Hoosiers, Hoosiers
    Illinois | Illinois Fighting Illini, Fighting Illini
    Purdue | Purdue, Purdue Boilermakers, Boilermakers
    Michigan St. | Michigan State, Michigan State Spartans
    Iowa St. | Iowa State, Iowa State Cyclones
    Kansas | Kansas Jayhawks, Jayhawks
    Kansas St. | Kansas State, Kansas State Wildcats
    Baylor | Baylor, Baylor Bears
    TCU | TCU, TCU Horned Frogs, Horned Frogs
    Texas Tech | Texas Tech, Texas Tech Red Raiders
    Duke | Duke, Duke Blue Devils, Blue Devils
    North Carolina | North Carolina Tar Heels, Tar Heels, UNC
    Virginia | Virginia Cavaliers
    Virginia Tech | Virginia Tech, Virginia Tech Hokies, Hokies
    Louisville | Louisville Cardinals
    Syracuse | Syracuse Orange
    Gonzaga | Gonzaga, Gonzaga Bulldogs, Zags
    UConn | UConn, UConn Huskies
    Connecticut | UConn, UConn Huskies
    Villanova | Villanova, Villanova Wildcats
    Creighton | Creighton, Creighton Bluejays
    Marquette | Marquette, Marquette Golden Eagles
    Houston | Houston Cougars
    Arizona | Arizona Wildcats
    Arizona St. | Arizona State, Arizona State Sun Devils, Sun Devils
    Colorado | Colorado Buffaloes
    Oregon St. | Oregon State, Oregon State Beavers
    Washington St. | Washington State, Washington State Cougars
    Vanderbilt | Vanderbilt, Vanderbilt Commodores, Commodores
    Wake Forest | Wake Forest, Demon Deacons
    Boise St. | Boise State, Boise State Broncos
    SMU | SMU, SMU Mustangs
    Memphis | Memphis Tigers
    Cincinnati | Cincinnati Bearcats, Bearcats
    Pittsburgh | Pitt Panthers, Pitt
    West Virginia | West Virginia Mountaineers, Mountaineers
    Maryland | Maryland Terrapins, Terrapins, Terps
    Rutgers | Rutgers, Rutgers Scarlet Knights
    Minnesota | Minnesota Golden Gophers, Golden Gophers
    Northwestern | Northwestern, Northwestern Wildcats
    Stanford | Stanford, Stanford Cardinal
    California | Cal Bears, California Golden Bears
    Georgia Tech | Georgia Tech, Georgia Tech Yellow Jackets, Yellow Jackets
    NC State | NC State, NC State Wolfpack
    Mississippi St. | Mississippi State, Mississippi State Bulldogs
    St. John's | St. John's, St. John's Red Storm, Red Storm
    Xavier | Xavier, Xavier Musketeers
    Providence | Providence Friars
    Butler | Butler Bulldogs
    UTSA | UTSA, UTSA Roadrunners
    Army | Army Black Knights
    Navy | Navy Midshipmen
    Air Force | Air Force Falcons
  `
    .trim()
    .split("\n")
    .map((line) => {
      const [name, aliases] = line.split("|").map((s) => s.trim())
      return [
        name,
        aliases
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      ]
    }),
)

/** Soccer clubs: the name Kalshi uses → the other names news uses. */
export const CLUB_NAMES: Record<string, string[]> = {
  "Manchester United": ["Manchester United", "Man United", "Man Utd"],
  "Manchester City": ["Manchester City", "Man City"],
  Tottenham: ["Tottenham", "Tottenham Hotspur"],
  "Tottenham Hotspur": ["Tottenham", "Tottenham Hotspur"],
  Arsenal: ["Arsenal", "Gunners"],
  Liverpool: ["Liverpool"],
  Chelsea: ["Chelsea"],
  Newcastle: ["Newcastle", "Newcastle United"],
  "Aston Villa": ["Aston Villa"],
  "West Ham": ["West Ham", "West Ham United"],
  Everton: ["Everton"],
  Brighton: ["Brighton", "Brighton & Hove Albion"],
  "Nottingham Forest": ["Nottingham Forest"],
  "Real Madrid": ["Real Madrid"],
  Barcelona: ["Barcelona", "Barça"],
  "Atletico Madrid": ["Atletico Madrid", "Atlético Madrid", "Atletico", "Atlético"],
  Atletico: ["Atletico Madrid", "Atlético Madrid", "Atlético"],
  "Bayern Munich": ["Bayern Munich", "Bayern"],
  "Borussia Dortmund": ["Borussia Dortmund", "Dortmund"],
  Dortmund: ["Borussia Dortmund", "Dortmund"],
  "Bayer Leverkusen": ["Bayer Leverkusen", "Leverkusen"],
  Leverkusen: ["Bayer Leverkusen", "Leverkusen"],
  PSG: ["PSG", "Paris Saint-Germain"],
  "Paris Saint-Germain": ["PSG", "Paris Saint-Germain"],
  "Inter Milan": ["Inter Milan", "Internazionale"],
  Inter: ["Inter Milan", "Internazionale"],
  "AC Milan": ["AC Milan"],
  Milan: ["AC Milan"],
  Juventus: ["Juventus", "Juve"],
  Napoli: ["Napoli"],
  Roma: ["AS Roma", "Roma"],
  Benfica: ["Benfica"],
  Porto: ["FC Porto"],
  Ajax: ["Ajax"],
  Celtic: ["Celtic"],
}
