/**
 * Words that make poor aliases on their own: names that are also everyday English words, US
 * states and big cities, and the surnames too common to point at one person. The entity index
 * (../entities.ts) never uses one of them alone to spot an entity in a text; the full name still
 * works ("Miami Heat", "Trae Young").
 *
 * All lowercase; compared with an alias lowercased and stripped of accents.
 */

const words = (s: string) => new Set(s.trim().split(/\s+/))

/** Everyday words that are also team, club, band, film or person names. */
export const COMMON_WORDS = words(`
  a about above across act action after again against age air all also always am an and any are
  art as at away back bad bank bay be bear bears beat best better big bill bills black blue blues
  board body book born boss bowl box boy break bridge bright brother brown bucks build bull bulls
  burn business but by call can capital capitals card cards care case cash castle center chance
  change chief chiefs city clear close club cold come cool core could country court cover crew
  cross crown cup cut dark day days dead deal dear death deep detonate devil diamond do dog dogs
  door down draw dream dreams drive drop dust early earth east easy echo edge eight elite elusive
  empire end energy even ever eye fair faith fall family fast father fear field fight final fire
  first five flash flight flow fly for force forest form fort fortune forward four fox free friday
  friend from front fury future game games general giant giants gift girl give glory go gold golden
  good grace grand great green ground group grow guard guardians hall hand happy hard harmony harvest
  have he head heart heat heaven heavy hero heroes heroic high hill history hold home honor hope
  horizon hot house hunter ice impact in inter iron island it jack jazz jet jets joy judge jump
  just justice keep key kid kind king kings kingdom knight lady lake land last late law lead legacy
  legend legends liberty life light lightning like line lion lions liquid little live long lord
  lost love luck lucky magic main major man march mark marvel master may me mercury mid might
  mind miracle mission monday moon more morning most mother mountain move music my name nation
  national nations native nature navy need never new news next nice night nine no noble north not
  nothing now ocean of off old on one only open or orange order other our out over pace page palace
  paradise park party past path patriots peace people phoenix pilot pioneer place plan planet play
  player point pole power premier pride prime prince pro project promise pulse pure queen quest
  race rain rangers rapid rapids ray rays real rebel rebels red reds rise river road rock rocket
  rockets rose round royal royals rule run rush safe saint saints same sea season second secret
  see seven shadow shark sharks ship shot side sign silver simple sister six sky smart snow so
  society soldier son soul sound south space spark sparks speed spirit sport sporting spring
  square star stars start state steel stone storm story strike strong sugar summer sun sunday
  sunshine super supreme sweet swift take talent team ten the thing third thunder tiger tigers
  time titan titans to today top tower town trade trail train tree tribe trinity true trust truth
  turn twin twins two under union unique united unity up us valley value vanguard victory view
  vision voice wall war warrior warriors watch water wave way we well west white why wild will
  win wind wing wings winner winter wise wish with wizard wizards wolf wolves woman wonder wood
  word work world year yes yellow you young youth zero
  athletic athletics avalanche bandits blade blaze brave braves cavalry chargers commanders
  dynamo earthquakes eclipse galaxy guardians hurricane hurricanes kraken mammoth mystics
  predators revolution senators sky texans timbers whitecaps wings
`)

/** US states, territories, DC and the largest US cities: as one-word or whole aliases they name a place, not a team. */
export const GEO_NAMES = words(`
  alabama alaska arizona arkansas california colorado connecticut delaware florida georgia hawaii
  idaho illinois indiana iowa kansas kentucky louisiana maine maryland massachusetts michigan
  minnesota mississippi missouri montana nebraska nevada ohio oklahoma oregon pennsylvania
  tennessee texas utah vermont virginia washington wisconsin wyoming
  atlanta austin baltimore boston buffalo charlotte chicago cincinnati cleveland columbus dallas
  denver detroit houston indianapolis jacksonville memphis miami milwaukee minneapolis nashville
  newark oakland orlando philadelphia phoenix pittsburgh portland providence raleigh richmond
  sacramento seattle tampa toronto tucson tulsa vancouver vegas winnipeg calgary edmonton ottawa
  montreal anaheim brooklyn manhattan albuquerque omaha louisville lexington honolulu anchorage
  fresno spokane boise reno akron dayton toledo syracuse rochester hartford trenton camden
  america canada mexico england france spain germany italy china japan russia ukraine israel iran
  brazil argentina india australia
  london paris manchester madrid milan munich berlin rome tokyo sydney melbourne moscow beijing
  shanghai dublin glasgow birmingham leeds lisbon amsterdam brussels vienna prague warsaw istanbul
  dubai doha riyadh seoul singapore toronto
`)

/** Multi-word places: never a team or club alias by themselves. */
export const GEO_PHRASES = new Set([
  "new york",
  "new jersey",
  "new mexico",
  "new hampshire",
  "new orleans",
  "north carolina",
  "south carolina",
  "north dakota",
  "south dakota",
  "west virginia",
  "rhode island",
  "los angeles",
  "san antonio",
  "san diego",
  "san francisco",
  "san jose",
  "kansas city",
  "oklahoma city",
  "salt lake city",
  "las vegas",
  "st. louis",
  "st louis",
  "green bay",
  "tampa bay",
  "golden state",
  "new england",
  "washington dc",
  "washington d.c.",
  "united states",
  "south korea",
  "north korea",
  "saudi arabia",
  "south africa",
  "new zealand",
  "united kingdom",
])

/**
 * The commonest US and international surnames: a last name alone only points at a person when it
 * isn't one of these (and no other tracked person shares it).
 */
export const COMMON_SURNAMES = words(`
  smith johnson williams brown jones garcia miller davis rodriguez martinez hernandez lopez
  gonzalez wilson anderson thomas taylor moore jackson martin lee perez thompson white harris
  sanchez clark ramirez lewis robinson walker young allen king wright scott torres nguyen hill
  flores green adams nelson baker hall rivera campbell mitchell carter roberts gomez phillips evans
  turner diaz parker cruz edwards collins reyes stewart morris morales murphy cook rogers gutierrez
  ortiz morgan cooper peterson bailey reed kelly howard ramos kim cox ward richardson watson brooks
  chavez wood james bennett gray mendoza ruiz hughes price alvarez castillo sanders patel myers long
  ross foster jimenez powell jenkins perry russell sullivan bell coleman butler henderson barnes
  gonzales fisher vasquez simmons romero jordan patterson alexander hamilton graham reynolds griffin
  wallace moreno west cole hayes bryant herrera gibson ellis tran medina aguilar stevens murray ford
  castro marshall owens harrison fernandez mcdonald woods washington kennedy wells vargas henry chen
  freeman webb tucker guzman burns crawford olson simpson porter hunter gordon mendez silva shaw
  snyder mason dixon munoz hunt hicks holmes palmer wagner black robertson boyd rose stone salazar
  fox warren mills meyer rice schmidt garza daniels ferguson nichols stephens soto weaver ryan
  gardner payne grant dunn kelley spencer hawkins arnold pierce vazquez hansen peters santos hart
  bradley knight elliott cunningham duncan armstrong hudson carroll lane riley andrews alvarado ray
  delgado berry perkins hoffman johnston matthews pena richards contreras willis carpenter lawrence
  sandoval guerrero george chapman rios estrada ortega watkins greene nunez wheeler valdez harper
  burke larson santiago maldonado morrison franklin carlson austin dominguez carr lawson jacobs
  obrien lynch singh vega bishop montgomery oliver jensen harvey williamson gilbert dean sims
  espinoza howell li wong reid hanson le mccoy garrett burton fuller wang weber welch rojas lucas
  marquez fields park yang little banks padilla day walsh bowman schultz luna fowler mejia davidson
  acosta brewer may holland juarez newman pearson curtis cortez douglas schneider joseph barrett
  navarro figueroa keller avila wade molina stanley hopkins campos barnett bates chambers caldwell
  beck lambert miranda byrd craig ayala lowe frazier powers neal leonard gregory carrillo sutton
  fleming rhodes shelton schwartz norris jennings watts duran walters cohen mcdaniel moran parks
  steele vaughn becker holt deleon barker terry hale leon hail benson haynes horton miles lyons
  pham graves bush thornton wolfe warner cabrera mckinney mann zimmerman dawson lara fletcher page
  mccarthy love robles cervantes solis erickson reeves chang klein salinas fuentes baldwin daniel
  simon velasquez hardy higgins aguirre lin cummings chandler sharp barber bowen ochoa dennis
  robbins liu ramsey francis griffith paul blair oconnor cardenas pacheco cross calderon quinn
  moss swanson chan rivas khan rodgers serrano fitzgerald rosales stevenson christensen manning
  gill curry mclaughlin harmon mcgee gross doyle garner newton burgess reese walton blake trujillo
  adkins brady goodman roman webster goodwin fischer huang potter delacruz montoya todd wu hines
  mullins castaneda malone cannon tate mack sherman hubbard hodges zhang guerra wolf valencia
  saunders franco rowe gallagher farmer hammond hampton townsend ingram wise gallegos clarke
  barton schroeder maxwell waters logan camacho strickland norman person colon parsons frank
  harrington glover osborne buchanan casey floyd patton ibarra ball tyler suarez bowers orozco
  salas cobb gibbs andrade bauer conner moody escobar mcguire lloyd mueller hartman french kramer
  mcbride pope lindsey velazquez norton mccormick sparks flynn yates hogan marsh macias villanueva
  zamora pratt stokes owen ballard lang brock villarreal charles drake barrera cain patrick pineda
  burnett mercado santana shepherd bautista ali shaffer lamb trevino mckenzie hess beil olsen
  cochran morton nash wilkins petersen briggs shah roth nicholson holloway lozano rangel flowers
  hoover short arias mora valenzuela bryan meyers weiss underwood bass greer summers houston
  carson morrow clayton whitaker decker yoder collier zuniga carey wilcox melendez poole roberson
  larsen conley davenport copeland massey lam huff rocha cameron jefferson hood monroe anthony
  pittman huynh randall singleton kirk combs mathis christian skinner bradford richard galvan
  wall boone kirby wilkinson bridges bruce atkinson velez meza roy vincent york hodge villa abbott
  allison tapia gates chase sosa sweeney farrell wyatt dalton horn barron phelps yu dickerson
  heath foley atkins mathews bonilla acevedo benitez zavala hensley glenn cisneros harrell shields
  rubio choi huffman boyer garrison arroyo bond kane hancock callahan dillon cline wiggins grimes
  arellano melton oneill savage ho beltran pitts parrish ponce rich booth koch golden ware brennan
  mcdowell marks cantu humphrey baxter sawyer clay tanner hutchinson kaur berg wiley gilmore russo
  villegas hobbs keith wilkerson ahmed beard mcclain montes mata rosario vang walter henson oneal
  mosley mcclure beasley stephenson snow huerta preston vance barry johns eaton blackwell dyer
  prince macdonald solomon guevara stafford english hurst woodard cortes shannon kemp nolan
  mccullough merritt murillo moon salgado strong kline cordova barajas roach rosas winters jacobson
  lester knox bullock kerr leach meadows davila orr whitehead pruitt kent conway mckee barr david
  dejesus marin berger mcintyre blankenship gaines palacios cuevas bartlett durham dorsey mccall
  odonnell stein browning stout lowery sloan mclean hendricks calhoun sexton chung gentry hull
  duarte ellison nielsen gillespie buck middleton sellers leblanc esparza hardin bradshaw mcintosh
  howe livingston frost glass morse knapp herman stark bravo noble spears weeks corona frederick
  buckley mcfarland hebert enriquez hickman quintero randolph schaefer walls trejo house reilly
  pennington michael conrad giles benjamin crosby fitzpatrick donovan mays mahoney valentine
  raymond medrano hahn mcmillan small bentley felix peck lucero boyle hanna pace rush hurley harding
  mcconnell bernal nava ayers everett ventura avery pugh mayer bender shepard mcmahon landry case
  sampson moses magana blackburn dunlap gould duffy vaughan herring mckay espinosa rivers farley
  bernard ashley friedman potts truong costa correa blevins nixon clements fry delarosa best
  benton lugo portillo dougherty crane haley phan villalobos blanchard horne finley quintana lynn
  esquivel bean dodson mullen xiong hayden cano levy huber richmond moyer lim frye sheppard mccarty
  avalos booker waller parra woodward jaramillo krueger rasmussen brandt peralta donaldson stuart
  faulkner maynard galindo coffey estes sanford burch maddox vo oconnell vu andersen spence mcpherson
  church schmitt stanton leal cherry compton dudley sierra pollard alfaro hester proctor lu hinton
  novak good madden mccann terrell jarvis dickson reyna cantrell mayo branch hendrix rollins rowland
  whitney duke odom daugherty travis tang archer
  muller schmidt schneider fischer weber wagner becker hoffmann schulz koch richter klein wolf
  martin bernard dubois thomas robert petit durand leroy moreau simon laurent lefebvre michel
  rossi russo ferrari esposito bianchi romano colombo ricci marino greco bruno gallo conti
  wang li zhang liu chen yang zhao huang zhou wu xu sun hu zhu gao lin he guo ma luo
  kim lee park choi jung kang cho yoon jang lim han oh seo shin kwon hwang ahn song
  singh kumar sharma gupta khan ali ahmed hussain shah patel
  silva santos oliveira souza rodrigues ferreira alves pereira lima gomes costa ribeiro carvalho
  ivanov smirnov kuznetsov popov petrov sokolov
  sato suzuki takahashi tanaka watanabe ito yamamoto nakamura kobayashi kato
`)

/**
 * Common first names: a person's last name that is also one of these ("Luke", "Xavier") is never an
 * alias by itself, and a last name right after one of them names someone else ("Denis Villeneuve"
 * is not "Xavier Villeneuve"). In entertainment, a run of capitalized words is taken for a person
 * only when it starts with one (a song or a show is otherwise just as likely).
 */
export const COMMON_FIRST_NAMES = words(`
  aaron abby abigail adam adrian aiden alan albert alex alexa alexander alexandra alexis alice alicia
  allen allison alyssa amanda amber amelia amy ana andre andrea andrew andy angel angela angelina anna
  anne annie anthony antonio april ariana ariel arthur ashley aubrey audrey austin ava avery bailey
  barbara barry ben benjamin beth betty beverly bill billie billy blake bob bobby bonnie brad bradley
  brady brandon brayden brenda brendan brett brian brianna brittany brooke bruce bryan bryce caleb
  cameron camila carl carlos carmen carol caroline carolyn carson carter casey catherine charles
  charlie charlotte chase chelsea cheryl chloe chris christian christina christine christopher
  cindy claire clara cody colin connor craig crystal cynthia dakota dale dan dana daniel danielle
  danny darius darren dave david dawn dean deborah debra denis dennis derek devin diana diane diego
  dominic don donald donna doris dorothy douglas drew dylan eddie edward elena eli elijah elizabeth
  ella ellie emily emma eric erica erik erin ethan eugene eva evan evelyn faith felix fernando frances
  francis frank gabriel gabriella gary gavin george gerald gina giovanni grace grant greg gregory hailey
  hannah harold harper harry hayden heather helen henry holly hunter ian isaac isabel isabella isaiah
  ivan jack jackson jacob jacqueline jade jaden jake james jamie jan jane janet janice jared jasmine
  jason javier jay jayden jean jeff jeffrey jenna jennifer jeremy jerry jesse jessica jesus jill jim
  jimmy joan joe joel john johnny jon jonathan jordan jorge jose joseph josh joshua joy juan judith
  judy julia julian julie justin kaitlyn karen katherine kathleen kathryn kathy katie kayla keith
  kelly ken kennedy kenneth kevin kim kimberly kyle laura lauren lawrence leah leo leon leslie levi liam
  lily linda lisa logan lori louis lucas lucy luis luke luna lydia madison maria marie marilyn mario mark
  marcus martha martin mary mason matt matthew maya megan melissa michael michelle miguel mike mila
  miles molly morgan nancy natalie nathan nathaniel nicholas nick nicole noah nora olivia oliver
  oscar owen pamela patricia patrick paul paula peter philip phillip rachel ralph randy ray raymond
  rebecca riley rita rob robert robin roger ron ronald rose ross roy ruby russell ruth ryan sam
  samantha samuel sandra sara sarah scott sean sebastian seth shane shannon sharon shawn shirley
  sofia sophia sophie stella stephanie stephen steve steven susan sydney sylvia taylor teresa terry
  theodore theresa thomas tiffany tim timothy tina todd tom tommy tony travis trevor tristan troy
  tyler valerie vanessa victor victoria vincent virginia walter wayne wesley william willie wyatt
  xavier zachary zoe
`)
