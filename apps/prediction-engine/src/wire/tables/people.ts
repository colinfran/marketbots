/**
 * People, hand-written where a name alone isn't enough: the ones markets and news refer to by a
 * last name, a title or an abbreviation ("Trump", "the President", "AOC"). Everyone else is found
 * by name in a market's own text (../entities.ts), with the last name as an extra alias when it is
 * distinctive.
 *
 * `spot` finds the person in a market's title and sub-titles (default: any alias as a whole word);
 * `aliases` are what the lexicon looks for in news.
 */

export type KnownPerson = { name: string; aliases: string[]; spot?: RegExp }

export const KNOWN_PEOPLE: KnownPerson[] = [
  { name: "Donald Trump", aliases: ["Donald Trump", "Trump", "President Trump"], spot: /\b(Trump|POTUS)\b|\bthe President\b(?! of\b)/ },
  { name: "JD Vance", aliases: ["JD Vance", "J.D. Vance", "Vance"], spot: /\b(JD|J\.D\.) Vance\b|\bVance\b/ },
  { name: "Elon Musk", aliases: ["Elon Musk", "Musk"] },
  { name: "Jensen Huang", aliases: ["Jensen Huang"] },
  { name: "Marco Rubio", aliases: ["Marco Rubio", "Rubio"] },
  { name: "Pete Hegseth", aliases: ["Pete Hegseth", "Hegseth"] },
  { name: "Howard Lutnick", aliases: ["Howard Lutnick", "Lutnick"] },
  { name: "Scott Bessent", aliases: ["Scott Bessent", "Bessent"] },
  { name: "Markwayne Mullin", aliases: ["Markwayne Mullin"] },
  { name: "Zohran Mamdani", aliases: ["Zohran Mamdani", "Mamdani"] },
  { name: "Gavin Newsom", aliases: ["Gavin Newsom", "Newsom"] },
  { name: "Alexandria Ocasio-Cortez", aliases: ["Alexandria Ocasio-Cortez", "Ocasio-Cortez", "AOC"], spot: /\bOcasio-Cortez\b|\bAOC\b/ },
  { name: "Chuck Schumer", aliases: ["Chuck Schumer", "Schumer"] },
  { name: "Hakeem Jeffries", aliases: ["Hakeem Jeffries", "Jeffries"] },
  { name: "Mike Johnson", aliases: ["Speaker Mike Johnson", "Speaker Johnson"], spot: /\bMike Johnson\b/ },
  { name: "Mitch McConnell", aliases: ["Mitch McConnell", "McConnell"] },
  { name: "Kamala Harris", aliases: ["Kamala Harris"] },
  { name: "Ron DeSantis", aliases: ["Ron DeSantis", "DeSantis"] },
  { name: "Josh Shapiro", aliases: ["Josh Shapiro"] },
  { name: "JB Pritzker", aliases: ["JB Pritzker", "J.B. Pritzker", "Pritzker"], spot: /\bPritzker\b/ },
  { name: "Wes Moore", aliases: ["Wes Moore"] },
  { name: "Vladimir Putin", aliases: ["Vladimir Putin", "Putin"] },
  { name: "Volodymyr Zelensky", aliases: ["Volodymyr Zelensky", "Volodymyr Zelenskyy", "Zelensky", "Zelenskyy"] },
  { name: "Xi Jinping", aliases: ["Xi Jinping"], spot: /\bXi Jinping\b|\bXi\b/ },
  { name: "Benjamin Netanyahu", aliases: ["Benjamin Netanyahu", "Netanyahu"] },
  { name: "Kim Jong Un", aliases: ["Kim Jong Un", "Kim Jong-un"] },
  { name: "Pope Leo XIV", aliases: ["Pope Leo XIV", "Pope Leo"] },
  { name: "Marine Le Pen", aliases: ["Marine Le Pen", "Le Pen"] },
  { name: "Pedro Sánchez", aliases: ["Pedro Sánchez", "Pedro Sanchez"], spot: /\bS[aá]nchez\b/ },
  { name: "Alberto Núñez Feijóo", aliases: ["Alberto Núñez Feijóo", "Feijóo", "Feijoo"], spot: /\bFeij[oó]o\b/ },
  { name: "Taylor Swift", aliases: ["Taylor Swift"] },
  { name: "Sam Altman", aliases: ["Sam Altman", "Altman"] },
  { name: "Mark Zuckerberg", aliases: ["Mark Zuckerberg", "Zuckerberg"] },
  { name: "Jeff Bezos", aliases: ["Jeff Bezos", "Bezos"] },
]

/** Lowercase words between a first and a last name ("Ludwig van Beethoven", "Marine Le Pen"). */
export const NAME_PARTICLES = new Set(["de", "da", "del", "della", "der", "den", "van", "von", "le", "la", "di", "du", "dos", "das", "bin", "al", "el", "ter", "ten"])

/** Generational suffixes, dropped before taking a last name. */
export const NAME_SUFFIXES = new Set(["jr", "jr.", "sr", "sr.", "ii", "iii", "iv", "v"])

/**
 * Words that never appear in a person's name: a run of capitalized words containing one is an
 * office, a place, an organization, a work or a date, not a person ("White House", "Truth Social",
 * "Commerce Secretary", "Pro Football").
 */
export const NON_PERSON_WORDS = new Set(
  `
  about above academy act action actions administration after agency agreement ai air airport album
  all amendment america american americans and annual app approval april arena army association at
  august authority award awards bank banking basketball before below best bill bills board book
  bowl box budget bureau business cabinet canal capital card center central centre championship
  chess christmas church city club coast college commission committee community company conference
  congress constitution corp corporation council country county court cup data day days december
  defense democratic democrats department desk district division east eastern economic edition
  election electoral energy english entertainment eve executive exchange express fall family
  february federal festival fifth film final first five fiscal football force foundation four fourth
  free friday fund game games general global gold golf google government grammy grand great group
  hall health high hockey holdings holiday home hot house inc index institute international island
  islands january july june labor lake league legislature less limited live ltd magazine march
  market may media meeting men mission monday month more most motor mountain movie museum music
  national navy network new news next night north northern november number obamacare october of
  office official olympic olympics open orders oscar oscars over pacific park parliament part party
  peace people place plan playoff policy poll post premier president presidential press price
  primary prime prize pro program project public race racing rate rating record records regional
  release report republic republican republicans research reserve review river road round royal
  rule saturday school score search season second secretary security senate senator september
  series service seven show six social society south southern space speaker special sport sports
  spring square st stadium state states station street studio studios summer summit sunday super
  supreme survey system team tech technology tennis test the third this three thursday time times
  title today top total tour tournament trade treasury trophy truth tuesday two union united
  university us usa valley versus vs war week weekly wednesday west western white will win winter
  women world year years
  source sources agencies strait straits attorney attorneys puerto good cape gulf peninsula water
  resources coalition sabha truths ranking member members images affairs ambassador commissioner
  chair chairperson leader leaders delegate delegates nominee nominees governor mayor representative
  judge justice police embassy ministry law laws files documents papers u.s u.k visual effects song
  songs beach standard cup winner winners finisher finishers biggest mover fastest practice pole
  position main round leaderboard
  `
    .trim()
    .split(/\s+/),
)
