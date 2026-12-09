# Architecture

How PredictionMarketBot is built and why: the deployment boundaries, the engine's loops, the universe and the watch set, the edge core and its three models, execution and risk, settlement and the forecast ledger, the agent, the news engine, the data model, the settings and the known limitations. The design follows the other two bots ([CRYPTO.md](CRYPTO.md), [STOCK.md](STOCK.md)): an always-on engine and a read-only dashboard, built on the same shared packages. The market, the models and the risk rules are its own. The plan and the research behind it (Alpaca's launch, Kalshi's market, the calibration study) are in [plans/PREDICTION.md](plans/PREDICTION.md). This document describes the code as built; where it differs from the plan, the differences are listed at the end. Running it: [SERVER.md §12](SERVER.md#12-predictionmarketbot-the-third-bot).

## Scope decisions

| Decision | Why |
| --- | --- |
| **Kalshi's event contracts through Alpaca, paper only** | On 2026-12-02 Alpaca opened Kalshi's Yes/No markets to its paper Trading API, with the same keys and endpoints as stocks ([plans/PREDICTION.md §1](plans/PREDICTION.md#1-what-alpaca-launched-2026-12-02)). Orders always go to `paper-api.alpaca.markets`; there is no live-trading code path. The bot has **its own paper account**, started at $10,000, so every P&L number belongs to it alone. |
| **Kalshi's public API for data, Alpaca for the account** | Kalshi's public market data (no key) is far richer than Alpaca's event-contract data, which has no order book, no WebSocket and no history. Kalshi provides the whole open-market list, order books with depth, candles and settled results. The bot reads Kalshi for discovery, prices, depth and history. It asks Alpaca only for the account, the orders, and Alpaca's own quote right before each order, because that quote is the price paper fills use. It opens no market-data stream on Alpaca. |
| **Long only, limit orders, no market making** | Alpaca accepts limit orders only, and only cash, long positions: No is bought, never shorted, and the bot may hold one side of a market at most. Every entry is a limit at Alpaca's touch that fills now or not at all: sent as a `day` limit and cancelled after 8 seconds, because Alpaca's paper simulator rejects `ioc` and `fok` on event contracts (below). The bot quotes no resting orders, because the paper simulator ignores queue position and depth, so a market maker's paper results would be fiction. |
| **Two deciders, one execution path** | A rule-based **edge core** trades only where code can compute a fair probability: sportsbook lines, weather ensembles, a volatility model. **The agent** handles what is news-driven and reviews the edges the core won't take alone. Both state a probability; code sizes every trade from it and runs the same risk checks on both. |
| **A forecast ledger decides which models trade** | Every probability the bot acts on is scored against the market's price at resolution (Brier score). A model that scores worse than the market stops opening positions by itself. A new model (weather, at launch) only records forecasts until its score is known. Kalshi's prices are well calibrated ([plans/PREDICTION.md §3.4](plans/PREDICTION.md#34-the-favoritelongshot-bias-kalshis-own-history)), so beating the price is the whole game. |
| **Fees always counted** | Each contract costs $0.02 per side: $0.01 to Kalshi, $0.01 to Alpaca. Alpaca's docs don't say whether paper charges them, so every edge, size and P&L counts them, whatever paper does. |
| **The owner's "risky" profile** | The owner asked for an aggressive bot: half Kelly, up to 10% of equity per market and 20% per event, 60 open positions, and entries from 4¢ of edge after fees. The 20% drawdown breaker the other bots have stays. |
| **A local model** | The agent runs on the same Qwen 3.6 35B-A3B as the other bots (llama.cpp, `local/qwen3.6-35b-a3b-q2`), on the server's GPUs. The model server got a fourth slot for this bot ([SERVER.md §12.4](SERVER.md#124-the-model-servers-fourth-slot)). |
| **Its own databases on the server** | Its books live in the database `predictionmarketbot` on the stack's `mongo`, with users `prediction_engine` and `prediction_web` and the role `prediction_dashboard`. Its history store is `prediction_history`. Both sit beside the other bots' and are never shared with them. |
| **Monorepo** | `packages/prediction-core` holds what the engine and the dashboard must agree on: settings, commands, events, documents, Kalshi's and Alpaca's shapes, the models' arithmetic and FIFO P&L. The engine runtime, the news engine, the agent runtime and the history store are the shared packages ([ARCHITECTURE.md](ARCHITECTURE.md)). |

## Components and boundaries

```
Browser ─https─▶ Caddy ─▶ prediction-web (127.0.0.1:3103) ─▶ MongoDB (Docker) ◀── prediction-engine (127.0.0.1:8791)
   │                                                                                 │  ▲  ▲
   └──── wss://engine.predictionmarketbot.app/v1/stream (reverse proxy) ─────────────┘  │  │
                Alpaca paper: REST (account, orders, positions, activities, quotes), trade_updates WS
                Kalshi public REST (open markets, quotes, books, candles, settled results)
                ESPN, The Odds API, Open-Meteo, NWS, Kraken, Yahoo (the models' inputs)
                63 free news sources (the wire, below); the scraper, llm, search and history store
```

- **The engine owns trading.** It is the only process that holds the Alpaca keys. It is also the only writer of orders, plans, settlements, forecasts and the universe. A MongoDB lease guarantees a single running instance.
- **The dashboard never trades and holds no broker keys.** It reads MongoDB; the engine copies the account, equity history, charts and the calibration table into `cache` for it. The dashboard writes only audit entries, sign-ins, login rate limits and bans. Its pages:
  - Live, Agent, Trades, News, Journal, About.
  - Holdings: positions grouped by category and event, with the owner's *Sell* button.
  - Markets: the universe by category; `/markets/[ticker]` shows the chart, the bot's forecasts and its decisions.
  - Analytics: the forecast ledger (Brier against the market, calibration, return per price bucket).
  - Admin: settings, system, and the Server page.
  - Public JSON: `/api/status`, `/api/days` and `/api/trades`.
- **Control goes straight to the engine, signed.** As in the other bots, the dashboard's server sends each command to the engine's `POST /v1/commands` ([STOCK.md](STOCK.md#components-and-boundaries)), signed with HMAC prefixes of this bot's own:
  - `pmb-request.` signs the commands;
  - `pmb-stream.` signs the stream tokens.

  Nothing signed for one bot verifies in another, even with the same secret. (The sign-in rate limit hashes addresses with its own salt too, `pmb-ip.`.)

  It takes the shared commands: pause, resume, the kill switch, `settings.update`, `wire.replay`, `agent.ask` and `agent.resume_entries`. Its own:
  - `position.close`: sell a position at the bid;
  - `order.cancel`;
  - `broker.sync`;
  - `universe.refresh`;
  - `agent.review`, for up to 5 tickers. It has its own schema because Kalshi's tickers are longer than the shared command allows.

  Every command is audited.
- **Pause and the kill switch** behave as in the other bots: they take effect in memory first and are saved after. While the bot is paused or halted it opens nothing; held positions wait for their settlement as always (the cut-loss rule still sells one its market has all but ruled out), and the owner can still sell. The kill switch can also liquidate: it sells every position at the bid (a day limit cancelled after 8 seconds) and keeps whatever fills.
- **Without broker keys, nothing trades.** Without `PREDICTION_ALPACA_API_KEY` and `_SECRET_KEY` the engine runs everything that doesn't need the account: the universe, quotes, models, news, history and the dashboard's markets. It shows the missing keys in three places:
  - the heartbeat's `broker.configured: false`;
  - a Discord warning at start;
  - every entry's rejection: `no Alpaca keys: the bot trades nothing`.

  Adding the keys and recreating the container starts trading.
- **No position depends on the engine to be safe.** The most a position can lose is what it cost: there is no margin and no shorting. Every position waits for its settlement whether the engine is up or down.

## The engine's loops

| Every | Job |
| --- | --- |
| 10 s | The heartbeat: the status the dashboard reads from the signed `GET /v1/status` (broker, Kalshi, the models' feeds, the news engine, the history store, the agent). Never stored. |
| 15 s | With keys only: the account and its event-contract positions from Alpaca. It writes the website's account snapshot to `cache`, updates the held positions, records the New York day's starting equity and checks the daily loss limit. A `summary.periodic` event goes out every 30 minutes. |
| 15 s | The **watch set's** quotes from Kalshi (below), for the core, the agent's tools and the dashboard. |
| 30 s | The universe's clock: a rebuild from Kalshi's open markets every `universe.refresh_minutes` (10). Kalshi's series list and Alpaca's listed series are read daily, Kalshi's open events hourly. |
| 60 s | Maintenance: order sync, resting fills, stale orders, settlement and the forecast ledger, positions against the books, and cash reconciliation every 30 minutes. After New York midnight it also writes the day's record. |
| 60 s | The edge core (below), never while an agent episode runs. |
| 60 s | Website data: Alpaca's equity history (1D every 5 minutes; 1W, 1M and 1A hourly) and price charts from Kalshi's candles. Held markets' charts refresh every 10 minutes. Every 2 hours, the charts of held, traded and decided-on markets of the last 30 days (at most 60) refresh. |
| 1 h | The calibration table's check. Once the table is 20 hours old it is rebuilt between 2 and 7 am New York time; with no table at all, at once. |
| 24 h | The macro calendar's coverage: an alert before it runs out of dates. |
| 5 s | The models' feeds, each at its own pace (below). |
| continuous | The news engine, and the history store: the watch set's 1-minute bars, the news archive and the backfill from Kalshi's candles. |
| 1 s | The agent: its observations, its watches and the next episode. |

Kalshi's markets trade around the clock and settle on New York time, so the bot's day is New York's calendar day, weekends included; there is no session. Fills arrive over Alpaca's `trade_updates` stream, within milliseconds of the order. Its orders don't name their side (`event_outcome` is missing; seen 2026-12-03), so the engine remembers the side of each order it sends (`rememberSide` in `bot/orders.ts`), and the side Alpaca's REST copy names is always written over a guess. Nothing else depends on the stream: the execution path waits for its own fills, and the REST sync every minute catches the rest.

## The universe

Every 10 minutes (`market/universe.ts`), the engine reads Kalshi's open markets without combos (`mve_filter=exclude`, about 61 pages of 1,000). It keeps the plain binary ones: combos and scalar markets are never traded. It then filters them to what the bot may trade (`untradableReason` in `market/markets.ts`):

- **Open**, in a category the bot trades (`universe.categories`). Kalshi's category names map onto the bot's. On by default: sports, politics, elections, economics, weather, entertainment, crypto, financials, commodities, science, mentions and world. Off by default: companies, health and other.
- **A series Alpaca lists**, from Alpaca's series list, read daily. Without the keys there is no list, and every series passes.
- **15 minutes to 60 days from the close** (`risk.min_minutes_to_close`, `max_days_to_close`).
- **A two-sided book** no wider than `risk.max_spread` (6¢), and a Yes midpoint from `risk.min_price` to `max_price` (4¢ to 96¢).
- **Enough trading**: at least `universe.min_volume_24h` (200) contracts traded in 24 hours, or `min_open_interest` (1,000) open.

Markets the bot holds, has orders on, or the agent watches are kept whatever the filters say ("tracked"). One that leaves the open list stays in memory as last stored.

Every market becomes a `markets` document, which the dashboard's Markets page reads. It holds:
- prices, volume, open interest and the close;
- the category and tags, from Kalshi's series list, and the event's title;
- the rules and the market's entities;
- the model's fair value and the better side's edge.

A market that fails a filter keeps its document, marked not tradable with the reason, until its TTL a week after its close. Each refresh also rebuilds the news engine's entity index from the universe (below) and tells the models what to fetch.

## Quotes and the watch set

Every 15 seconds (`market/quotes.ts`), the engine reads Kalshi's touch for the **watch set**, 100 markets a request (`GET /markets?tickers=`). The set is ordered by importance and capped at `universe.watch_size` (600, about 6 requests):
1. held markets;
2. markets with open orders;
3. the agent's watches;
4. tradable markets with a positive model edge, best first;
5. the universe's 300 busiest markets.

Each poll does four things:
- updates the market in memory, and in the collection when it changed;
- streams `market.ticker` (not stored);
- adds to each market's 1-minute bar of the Yes midpoint, for the history store;
- hands every market's quote, with the one before, to the agent's observers.

Kalshi's order book is read only when needed: the depth check before an order, and the agent's `market` tool. It is cached for 5 seconds. Before an order, a quote older than 30 seconds is read again.

A market's price is its Yes side: the bid, the ask and the last trade. A No contract's ask is 1 − the Yes bid. The market's probability is the Yes midpoint. A held contract is marked at the bid it could be sold for.

## The edge core

Rules, not the agent, trade wherever code can compute a fair probability (`bot/core.ts`; the models are in `src/models`). The core runs once a minute, never while an agent episode runs:

1. **Fair values.** Every tradable or held market a model covers is priced from the models' cached feed data. Pricing is synchronous and cheap; the network work happens in the feeds' own loops. Each model returns a probability of Yes and its **confidence**, 0 to 1, based on the match quality, the data's age and how well its sources agree.

   The **edge after costs** of buying a side is `P(outcome) − price − $0.02`, where Yes is bought at the ask and No at 1 − the bid; the better side's edge counts. The fair value and the edge are kept on the market for the Markets page, the watch set and the agent: in memory every pass, and in the collection when either moved by half a cent.
2. **Its positions' probabilities.** Each pass refreshes the probability on each core plan (the dashboard, the agent's book), even outside Alpaca's hours. The core never sells on its model: a position is held until its market settles, or until the cut-loss rule sells it (see *Held to settlement, unless lost* below).
3. **Entries**, best edge first, at most 3 tries a pass. A candidate is a tradable market the bot doesn't hold, with an edge of at least `edge.core_min` (4¢), from a model that is switched on. The core then checks:
   - **Confidence below `core.min_confidence` (0.6), or an edge above `edge.review_above` (15¢):** the market goes to the agent instead, as a P1 review at most once per market per hour, and the core doesn't trade it. An edge that large usually means the model missed something.
   - **A model not in `core.models`:** its edge is recorded as a forecast, at most once per market every 6 hours, and scored at resolution like any other, but nothing is traded. `core.models` is `["sports", "levels"]` by default, until the owner adds weather in Admin. Weather was left out because on 2026-12-03 it disagreed with Kalshi by 60 points or more in places, so it scores before it trades.
   - **The S&P 500 and the Nasdaq-100 on the volatility model, while `models.levels.index_entries` is off** (the default since 2026-12-09): the same, a forecast and no trade (*The indices score first*, above).
   - **The skill gate** (below): a model whose recent forecasts on the market's category score worse than the market opens nothing there.
   - **Otherwise, an entry** through the one execution path (below), with the model's probability for the side and the model's inputs as evidence. A market that is refused or doesn't fill isn't tried again for 15 minutes.

A model whose fair value is 30 points or more from the market's midpoint gets its confidence cut to 70% (`distrustFar` in `models/index.ts`). A value that far off is more often a mapping mistake than an edge, so it clears the core's threshold only with high confidence to begin with, and usually goes to the agent instead.

Every attempt is recorded:
- as a `decisions` document, with `trigger_kind: "core"` and the model;
- every entry also as a `forecasts` entry;
- what the core saw is streamed as `model.edge`, owner-only, at most once per market per half hour unless it acted.

`core.enabled` turns entries off; fair values and the plans' probabilities are still computed. `core.max_positions` (40) caps the core's own positions.

**The agent's overlay.** Core positions show in the agent's book as EDGE CORE, with their model. Like its own, they wait for their settlement or the cut-loss rule: the agent only buys.

## The models and their feeds

There are three models (`src/models`), each fed by free public data fetched in the background (`src/feeds`), and only for what the universe needs (`FairValues.want` after each refresh).

How the feeds run:
- They share one 5-second tick, and each paces itself.
- A failing feed backs off exponentially, up to 30 minutes, and reports its health in the heartbeat. It only nulls its own model's values.
- Each model has a switch in Admin (`models.<name>.enabled`).

The arithmetic (de-vig, normal and Poisson probabilities, the ensemble kernel, the lognormal, Kelly and Brier) is pure and tested, in `@mb/prediction-core/models`.

### Sports: the sportsbook consensus

The sports model covers full-game winner, spread and total markets (`KX<league>GAME`, `SPREAD`, `TOTAL`) of the leagues in `models.sports.leagues`. On by default: NFL, college football, NBA, men's college basketball, NHL, MLB, the Premier League, La Liga, the Champions League and MLS. Women's college basketball, Serie A, the Bundesliga, Ligue 1 and Liga MX can be added. Half-time, quarter and period markets are left out.

**Lines**
- **ESPN's public scoreboards** (unofficial, no key) carry DraftKings' moneyline, spread and total for the NFL, college football and soccer. The feed reads one request per league and New York date:
  - every minute when a game on the board is in play or starts within the hour;
  - every 5 minutes for today and tomorrow;
  - every 30 minutes further out.
- **The Odds API** (free plan, `PREDICTION_ODDS_API_KEY`) fills in the leagues ESPN shows no lines for: NBA, NHL, college basketball and MLB. It gives a consensus of the US books: each book's moneyline de-vigged, then averaged; the median spread and total, priced from the books that offer exactly that number.
  - Each wanted league is pulled once a New York day, busiest first.
  - Before games starting within 3 hours, a league can be pulled again, once its last pull is at least 3 hours old.
  - Spending stays within `models.sports.odds_api_daily_credits` (16) a day. A pull costs one credit per market type: 3 with spreads and totals, 1 without.
  - The answer's `x-requests-*` headers keep the count, saved in `cache` across restarts.

**Matching** (`models/match.ts`). A wrong match prices the wrong question, so matching is strict:
- The two teams come from the market's rules ("…the Dallas vs Seattle Pro Football game…").
- They are matched to a game by name: an exact match, a word prefix, or a weaker form, after normalizing Kalshi's abbreviations, "St." for "State" and the like.
- The game's date must be within a day of the event ticker's New York date.
- The event ticker's team codes ("PITJAC") count as a match when they are exactly ESPN's two abbreviations.
- Both teams must match, and a tie between two games is no match.

**Pricing**
- **Winners**: the de-vigged moneyline, three-way for soccer, where Kalshi lists the tie. Without a moneyline, the spread alone, at lower confidence.
- **Spreads and totals**: a normal distribution of the margin or the total around the book's number, centred by the prices at that number. The standard deviations of the margin: NFL 13.5, college football 15.5, NBA 12, college basketball 11, NHL 2.3, MLB 4.2 points; the totals' are similar.
- **Soccer's spreads and totals**: two Poisson scoring rates, fitted to the de-vigged 1X2 and the total's over price.

**Confidence.** The base depends on the market:

| Market | Base confidence |
| --- | --- |
| Winner | 0.85 (0.7 from the spread alone) |
| Spread within 1.5 points of the book's number | 0.65 |
| Spread further out | 0.5: the normal misses the key numbers (NFL 3 and 7) |
| Total within 3 points of the book's number | 0.65 |
| Total further out | 0.55 |
| Hockey spread or total | 0.55 |
| Soccer spread or total | 0.6 |

The base is then adjusted:
- scaled by the match quality, from ×0.7 to ×1;
- +0.05 for a consensus of three books or more;
- ×0.9 for an ESPN board over 30 minutes old; past 6 hours, no price at all;
- ×0.9 for Odds API lines over 6 hours old, ×0.75 over 12.

**Pre-game only.** Once a game has started (by ESPN's state, else its start time), the model prices nothing and the execution path refuses new entries in play. With `models.sports.in_play_entries` on, it prices in-play games at half the confidence. Exits are always allowed.

**Weaknesses**
- One book (DraftKings) behind ESPN's lines.
- The normal approximation away from the book's number.
- The Odds API's 500 credits a month.
- ESPN's API is unofficial.

### Weather: the ensemble forecast

The weather model covers the daily high and low temperature markets of 24 cities: Los Angeles, San Francisco, Seattle, San Diego, Las Vegas, Denver, Phoenix, Austin, Chicago (Midway), Houston (Hobby), Dallas–Fort Worth, Minneapolis, New Orleans, Oklahoma City, San Antonio, New York (Central Park), Miami, Philadelphia, Boston, Atlanta, Washington (Reagan), Newark, Trenton and Louisville.

Each series settles on one station's NWS climate report. A market belongs to this model only when its rules name that station's CLI code; a market on another station is left alone. Rain markets (`KXRAIN…`) have no model, because ensemble probabilities of "any measurable rain" are poorly calibrated; the agent judges them.

**Inputs**
- **Open-Meteo's ensemble API** (free, no key): hourly temperature from GFS's 31 members and ECMWF's 51, 82 forecasts per station, read hourly.
- **NWS's API** (no key; it requires a User-Agent with a contact):
  - the point forecast's daytime highs and overnight lows, read hourly;
  - the station's observations since the start of the climate day, every 10 minutes, for stations with a market on today's date.

**Pricing.** The station's climate day runs midnight to midnight, local standard time. Each member's high (or low) is the extreme of the hours still to come, adjusted in three ways:
1. corrected toward the station's latest reading, the correction fading over six hours;
2. recentred three quarters of the way toward NWS's forecast, by at most 6°F, because the ensemble's hourly-sampled maxima run 2–3°F under NWS's highs;
3. bounded by what the station has already observed today, within its rounding.

A Gaussian kernel around each member then gives the probability of the market's bracket; Kalshi's whole degrees are widened by half a degree. The kernel's width is `models.weather.min_kernel_sd` (1.5°F), widened 15% per day of lead.

**Confidence**: at most 0.75, then cut:
- ×0.85 without an NWS forecast;
- ×0.8 when NWS and the ensemble mean differ by more than 5°F;
- ×0.85 for an ensemble over 7 hours old, ×0.6 over 13; past 24 hours, no price at all;
- ×0.85 more than a day and a half ahead;
- ×0.85 with fewer than 60 members;
- ×0.6 when the day is three hours in without a recent observation.

**Weaknesses**
- The kernel's width is a setting, not each station's learned forecast error (which the plan had).
- The hourly ensemble misses sub-hourly peaks.
- On its first day it disagreed with Kalshi by 60 points or more in places.
- Its confidence starts at 0.75 at most, and falls to 0.525 when 30 points or more from the market, so its big disagreements go to the agent as reviews.

Weather is priced, shown and scored, but by default the core doesn't trade it.

### Levels: the volatility model

The levels model prices Kalshi's price-level markets as digital options:
- **Crypto**: Bitcoin, Ethereum, Solana, XRP and Dogecoin, at or above a strike, in a range, or up or down over 15 minutes (`KXBTCD`, `KXBTC`, `KXBTC15M` and the like).
- **Indices**: the S&P 500 and the Nasdaq-100 at the hour and at the close (`KXINXU`, `KXINX`, `KXNASDAQ100U`, `KXNASDAQ100`).
- **Natural gas** at 5 pm (`KXNATGASD`).

A market belongs to the model only when its rules name the settlement source the model expects: CF Benchmarks, the S&P 500, the Nasdaq-100 or natural gas.

**Inputs**
- **Kraken's public API**, for the coins:
  - the spot price every 15 seconds. Kalshi settles on CF Benchmarks' real-time indices, which track the big USD venues within a few dollars;
  - 5-minute candles every 5 minutes, hourly candles every 30 minutes.
- **Yahoo's chart API** (unofficial; it needs a browser-like User-Agent), for `^GSPC`, `^NDX` and `NG=F`: 5-minute bars every minute while the instrument trades, every 15 minutes otherwise. Yahoo's 10:00 S&P print matched Kalshi's settlement to the cent.

**Pricing.** The probability that a driftless lognormal finishes beyond the strike, or inside the range, at the market's close, from the spot and the annualized volatility:
- **Coins**: the larger of the last day's 5-minute and the last 30 days' hourly volatility, so a calm day doesn't thin the tails.
- **Indices**: the session's 5-minute volatility, on a year of 252 sessions of 6.5 hours.
- **Floors**: the volatility never goes below `models.levels.crypto_vol_floor_pct` (25%) or `index_vol_floor_pct` (8%).
- **Session**: index markets are priced only during the regular session, and only for a settlement in the same session.

**Confidence.** The base is 0.75 for Bitcoin and Ethereum, 0.7 for the other coins and the indices, and 0.6 for natural gas. It is then cut:
- ×0.8 without a realized volatility;
- ×0.75 for a strike more than one standard deviation away. A lognormal's tails are thin: Kalshi's crypto wings imply 85–100% volatility where 60% was realized;
- ×0.85 for a spot price over 2 minutes old. Past a maximum age there is no price at all: 10 minutes for coins, 20 for the rest, 2 for 15-minute markets;
- ×0.7 within 10 minutes of the close, where the settlement average and the venue basis matter more than the model.

15-minute markets are capped at 0.5 (×0.6 within 3 minutes of the close). That is below the core's threshold, so they go to the agent, never straight to an order.

**Left out**
- Gold and silver: they settle on a spot price, but Yahoo has only futures, about 0.7% above spot, which is wider than the strike spacing.
- WTI: its rules name a different date and strike than its title.
- Monthly highs and lows: they are barrier questions, not a close.

**The indices score first** (`models.levels.index_entries`, off; the owner's call, 2026-12-09). The core trades the model on crypto and natural gas, and only records forecasts on the S&P 500 and the Nasdaq-100, as for a model left out of `core.models`: no orders and no hand-off to the agent. In its first week, held to settlement, the core's index positions won 3 of 26 (−$17,795 on $24,657) and its crypto positions 24 of 41 (+$7,504 on $17,002). On the index buys the model said 40% on average, the market 32%, and 12% won. On Dec 7 it bought both tails of each index, far above and far below the morning's level, and the indices closed between them. The skill gate judges each category on its own (*The forecast ledger*, below), and Analytics shows the model's *Financials* row: once it beats the market, the owner can turn the switch back on from Admin.

### The calibration table

Kalshi's prices are well calibrated. The 2026-12-02 study of 4,218 settled markets found that once the spread and the fee are paid, buying either side loses 1–5¢ a contract in almost every price bucket ([plans/PREDICTION.md §3.4](plans/PREDICTION.md#34-the-favoritelongshot-bias-kalshis-own-history)). So the calibration is **not a trading model**.

The table is rebuilt nightly (`bot/calibration.ts`):
- **Source**: settled binary markets of a fixed list of 36 busy series over the last 40 days, at most 40 per series, one candle request each, paced a second apart.
- **Contents**: per category (and for all categories together), per horizon before the close (1, 6, 24 and 48 hours) and per 10¢ price bucket: how often Yes won, and what buying either side at the touch and holding to settlement made after the fee.

The agent's `market` tool quotes the cell for a market's price and time to close: its category's cell when that cell holds at least 50 markets, else the all-categories cell. The table changes no model's confidence; the plan's idea of checking models against it became `distrustFar`, a simpler check against the live price.

## Execution and risk

The edge core, the agent and the owner share one execution path (`bot/execute.ts`). It runs one request at a time, so two deciders can never both pass a cap that only one of them fits under. Every request becomes a `decisions` document with every rule evaluated in order, pass or fail; the first failure is the rejection's reason.

**Entry checks**, in order:

1. The engine is running, the kill switch is off, no breaker pauses entries, and the broker is configured.
2. The market is in the universe, open, unsettled and tradable.
3. The close is 15 minutes to 60 days away. A sports game must not be in play, unless `models.sports.in_play_entries` is on.
4. The side's price on Kalshi, from a quote at most 30 seconds old, is within `risk.min_price`–`max_price`, and the Yes spread is at most `risk.max_spread`.
5. Alpaca lists the market as active (its contracts endpoint, per event, cached 10 minutes), and **Alpaca's quote is within `risk.quote_tolerance` (2¢) of Kalshi's**, because Alpaca's paper fills use its own quote.
6. For an immediate order, the most the decider will pay (`max_price`) is at or above Alpaca's ask.
7. **The side**: by the decider's probability, the other side must not be the cheap one (its probability, 1 − p, less its price on Kalshi and the fee, must not be positive). A decision whose own probability favors the other side has its sides swapped: on 2026-12-03 an agent decision argued for Yes at 97.8% and answered No at 97.8%.
8. **The edge**: the decider's probability, less the limit (Alpaca's ask rounded up to a cent), less the $0.02 fee. It must be at least `edge.core_min` (4¢) for the core, or `edge.agent_min` (5¢) for the agent.
9. **No position or order on the market**: no position on either side and no open order on it. The bot never adds to a position or holds both sides, and Alpaca would refuse it anyway.
10. **The re-entry cooldown**: the bot hasn't left the market, by a sale or a settlement, within `risk.reentry_cooldown_minutes` (60).
11. **The day and the book**: the New York day's loss limit, orders per day (`risk.max_orders_per_day`, 200), open positions (`risk.max_open_positions`, 60), and for the core its own `core.max_positions`.
12. Room under the event's cap (`risk.max_event_pct`, 20%) and the category's (`max_category_pct`, 60%), counting positions at cost and open buy orders; and cash beyond the reserve (`risk.cash_reserve_pct`, 5%).
13. **Book depth**: the order may take at most `risk.max_book_take_pct` (50%) of the contracts Kalshi's book shows at or better than its price.
14. **The size** (below): at least one contract and at least `risk.min_order_usd` ($5).

**Sizing.** The Kelly stake of a contract bought at `c` (the price plus the fee), which pays $1 with probability `p`, is `(p − c) / (1 − c)` of equity. Code multiplies it by `risk.kelly_fraction` (0.5: half Kelly), and for the agent by its conviction (0.75× at 1 up to 1.25× at 10). The stake is then capped by:
- the position cap (`risk.max_position_pct`, 10% of equity);
- the room left in the event and the category;
- the deployable cash;
- the book-depth cap.

The size is rounded down to whole contracts.

Two figures behind the caps:
- **Equity** is Alpaca's, plus the settled payouts Alpaca hasn't paid yet.
- **Cash** is Alpaca's `cash`: event contracts are cash only. (`buying_power` reads twice the cash: it is the stock margin multiplier.)

**Alpaca's hours** (`risk.alpaca_hours_only`, on by default). On 2026-12-03 at 3–4 am New York time, every event-contract order the bot or a probe sent stayed `pending_new` (a one-contract buy at the ask of the busiest market, for 90 seconds), `ioc` and `fok` were rejected within milliseconds with no reason, and `day`, `gtc` and `gtd` were accepted but never worked; Alpaca's clock said the stock market was closed. So, until shown otherwise, no order (entry or exit) goes to Alpaca while its clock says the stock market is closed: the check *Alpaca's hours* refuses it, the agent's LIMITS say so, and the core's entry ideas wait. Verified at the open the same day: in the stock market's hours, 13 of 14 buys filled within 0.2 s (one in 3 s), and the 14th was cancelled after 8 s when the price moved. The setting turns this off if fills ever work around the clock.

**The order** is a limit at Alpaca's ask that fills now or not at all: Alpaca's paper simulator rejects `ioc` and `fok` on event contracts though its docs list them, so `submit` sends a `day` limit, waits 8 seconds (`IMMEDIATE_WAIT_MS`) for the fill, cancels what's left and reads the final state. Nothing rests. The path also supports `gtd` resting orders with an expiry, but no decider sends one yet: the agent's answer has no expiry field.

Every order carries a `pmb-` client id. When Alpaca refuses an order, its message is saved on the order verbatim (`reject_reason`), logged, streamed and shown; a 403 such as *cannot open no while yes is held for this market* lands there.

After a fill:
- the position gets its plan in `position_plans`: the book, the model, the probabilities, the entry price, the thesis and the close (`take_profit` and `stop` are always null);
- the forecast is recorded;
- `order.filled` and `position.opened` are streamed;
- Discord gets a message, such as *Bought 120 No on "…" at 46¢, sportsbook consensus 58%*.

**Held to settlement, unless lost.** Every position, the core's and the agent's, is held until its market settles, with one exception: **the cut-loss rule** (`bot/cut-loss.ts`, the owner's rule since 2026-12-08) sells a position its market has all but ruled out, for what's left, rather than hold it to $0. On every watch-set poll (15 s) it checks each plan on Kalshi's quote:

- the side held is bid at or below `exit.max_bid` (15¢): the market gives it that chance or less;
- and at or below `exit.max_share_of_cost` (0.5) of what the position cost: it has lost half its value or more;
- and the sale recovers at least `exit.min_recovery` (3¢) a contract after the 2¢ fee;
- all three for `exit.confirm_minutes` (3) in a row; a quote that recovers in between starts the count again.

Then it sells the whole position at Alpaca's bid (decider `rules`, trigger `price_move`). `Execution.exit` checks the same three on Alpaca's bid, the price the sale gets (the check *cut loss*). A refusal or an unfilled sale is tried again after 5 minutes. Outside Alpaca's hours, what's due waits for the open. A market the rule sold is never bought again, by the core or the agent (the entry check *not cut here*). `exit.cut_losses` turns the rule off. Apart from the rule, only the owner sells, with the *Sell* button or the kill switch's liquidation: `Execution.exit` refuses any other seller (the check *seller*, recorded as a rejected `sell` decision).

The thresholds come from a replay. Kalshi's minute-by-minute prices for the 67 core positions of Dec 3–7, with each position's real result, show what each candidate rule would have done against holding to settlement:

| Rule (with 3¢ recovered after the fee) | Against holding | Winners it would have sold |
| --- | --- | --- |
| bid ≤ 15¢ and ≤ half the cost, 3 minutes (chosen) | +$4,800 | 1 (−$85) |
| bid ≤ 10–20¢ and ≤ half the cost, 3 minutes | +$3,600 to +$5,000 | 1–2 (up to −$250) |
| looser: bid ≤ 25–30¢, or ≤ two-thirds of the cost | +$1,500 to +$5,900 | 3–9 (−$1,000 to −$7,500) |

A long shot is never sold by it. On 2026-12-07 the core bought seven Yes positions on the S&P 500 and the Nasdaq-100 finishing far above the morning's level, at 9–21¢ and up to 13,500 contracts at a time; within an hour or two most were bid at 0–3¢, and after the 2¢ fee there was nothing to recover. They lost $9,632 that day, and no exit rule could have saved much of it: the losses were in the buying. The rule is for positions bought dear that slide: on the same day, two No positions on Bitcoin bought at 71¢ and 74¢ fell to 15–23¢ over the afternoon and settled at nothing; the rule would have recovered about $700 of their $2,876.

**Before 2026-12-08: held to settlement.** On 2026-12-03 the owner ruled that the bot never sells. Until then the core sold when its model turned against a position by its entry edge, or when the bid passed its model by `edge.exit`, and take-profits and stops (the agent's) sold on the bid. That morning the S&P 500 and the Nasdaq-100 rallied, and between 11:03 and 11:06 ET the core sold seven No positions on their 4 pm levels, minutes after buying them: $1,822 lost ($1,997 with three Dogecoin sales in the same minutes), often below what its own model said they were worth (No at 6¢ that it valued at 17%), and the drawdown breaker tripped. So the core's exits, `edge.exit`, take-profits and stops, the agent's `sell`, `adjust_exits` and `hold`, and its wake-ups about held positions all went. Kalshi's results, read on 2026-12-08, show all seven lost at settlement: the sales got back $808 that holding would have lost too, and $1,575 with Dec 3's other model exits. The loss was in the buys, not the sales. Then, from Dec 3 to Dec 7, holding everything to the end lost the whole cost of every losing position, and the owner asked for a way out of the ones that were clearly lost.

**The owner's sales** sell the whole position at Alpaca's bid, rounded down to a cent (a day limit cancelled after 8 seconds, as for entries; refused outside Alpaca's hours), after cancelling the bot's open orders on the market. They run whatever the run state. A sale that finds no buyer fails. The realized P&L counts the fee on both sides.

**The day.** The New York day's P&L is measured from its starting equity, pending payouts included. That equity is recorded at the day's first account refresh, or after a restart taken from Alpaca's `last_equity`. At −`risk.max_daily_loss_pct` (20%), new entries stop for the rest of the New York day, with one Discord warning; positions are held, and exits carry on.

**Breakers.** The agent's breakers come from `@mb/agent` unchanged:
- Equity 20% below its peak since the agent was turned on or resumed pauses new entries, both the agent's and the core's, for 24 h: then the pause lifts by itself and the drawdown counts afresh from the equity then (the owner's rule, 2026-12-03). The owner can resume them sooner from the Agent page. Positions held wait for their settlement either way.
- A slow model, or a run of invalid answers, pauses the agent's entries only while it lasts.

## Settlement and reconciliation

Each minute (`bot/settlement.ts`), the engine reads from Kalshi the held markets, and the markets of open forecasts whose close has passed (up to 100). A market with a result is settled in the books at once:

- **The payout**: $1 a contract on the winning side, nothing on the losing one. A void market pays Kalshi's settlement value, or the entry price back without one, and counts as neither won nor lost.
- **A `settlements` document** with:
  - the contracts still held, from the fills, first in first out. A position the books have no fills for uses Alpaca's average price;
  - the price paid and the fees, apart;
  - the payout and the P&L net of both.
- **The rest**: `position.settled` on the stream, *Won $54.00* or *Lost …* on Discord, the forecast ledger scored, the plan deleted and the market marked settled.

Alpaca closes the position by itself and pays the payout as a non-trade activity, up to 24 hours later. Until then the settlement counts as a **pending payout** in equity, so a won position never looks like a loss. A settlement counts as pending when it happened within the last 3 days, hasn't been reconciled yet, and its position is gone from Alpaca.

Every 30 minutes, `reconcileCash` marks the settlements whose payout has arrived: a non-trade activity that names the market, by its symbol or in its description. The activity's type is undocumented, so each new type is logged once (`Alpaca non-trade activity`). After 3 days, a settlement whose payout hasn't arrived stays unreconciled and stops counting as pending.

**Positions against the books** (each minute):
- A position the bot's own order bought, without a plan (a resting order that filled), is adopted, with a plan from its decision.
- A position no order of the bot bought is reported once a New York day and never touched.
- A plan whose position is gone, with no open buy order and an unsettled market, is dropped after 10 minutes.

A position that disappears from Alpaca after its market settled is expected, not a mismatch.

## The forecast ledger

Every probability the bot acts on becomes a `forecasts` document (`bot/ledger.ts`), with the market's Yes midpoint at that moment:
- each core entry, with the model's probability;
- each agent entry, with the agent's own;
- each shadow forecast of a model the core doesn't trade.

When the market resolves, each forecast gets its Brier score, `(p − outcome)²`, next to the market's; a void market scores none. Forecasts on markets the bot sold before the result are scored too.

**The skill gate** (`core.skill_gate`, on). A model's skill on a category over its last `core.skill_window` (200) scored forecasts there is `1 − Σ its Brier / Σ the market's`. Once the model has `core.skill_min_forecasts` (100) scored forecasts on the category, a negative skill stops it opening positions there until it scores better again. Each category is judged on its own (since 2026-12-09), so the volatility model's index record can't stop its crypto trades, or the reverse; Analytics shows a row per category for a model that forecasts several. Its exits go on, and the reason shows in the `model.edge` stream.

Analytics shows the ledger per model and category: the bot's Brier against the market's, the calibration curve, and the return per price bucket.

## Maintenance and the day's record

Each minute, without AI (`bot/maintenance.ts`), maintenance:
1. syncs orders from Alpaca: the last 14 days, plus any order still recorded as open;
2. announces resting orders' fills;
3. cancels the bot's open orders on markets that closed or settled, and entries without an expiry older than a day;
4. settles;
5. reconciles positions, and every 30 minutes, cash.

After New York midnight it writes the day just ended to `daily_stats`, the Journal's day, and streams `daily.stats`. The record holds:
- equity at the day's start and end, and the P&L;
- fills, buys and sells;
- settlements won and lost, and fees;
- realized P&L by category and by book (core or agent);
- the best and the worst market.

## The agent

An agent on the local model decides beside the edge core ([plans/LOCAL-AI.md §8](plans/LOCAL-AI.md#8-the-agent), `@mb/agent` and `src/agent/`). It is the same runtime as the other bots': code wakes it when something matters, and in each wake-up (an *episode*) it looks things up step by step and answers with decisions, which code checks, sizes and executes. Kalshi trades around the clock, so the agent is awake around the clock. Its level is `agent.level`: **on** (the default) trades the paper account; **off** leaves only the edge core, the cut-loss rule and maintenance running.

**What wakes it** (observations scored in code and queued per subject, as in the other bots):

| Source | Priority |
| --- | --- |
| News about an entity of a held market: any review candidate of the policy (below) on a held subject | P0 |
| News naming one to three entities not held, at evaluate severity, in an entry category | P1 |
| A market-wide item at critical severity while anything is held | P0 |
| A model edge the core won't take alone: confidence below `core.min_confidence`, or an edge over `edge.review_above`. Once per market per hour | P1 |
| A digest of the 8 busiest tradable markets no model covers (Mentions and held markets left out), every `schedule.digest_hours` (3) | P3 |
| Its own watches (price, move, news, time) | the watch's |
| A quiet-time review, after `agent.sweep_minutes` (2 h) without a wake-up | P2 |
| The owner's question (Agent page), read-only | P2 |
| The owner's *Wake the agent* (`agent.review`, up to 5 tickers) | P1 |

A wake-up made only of entry ideas (the core's model edges) is skipped without an episode while no buy could happen: no broker, entries paused, or an envelope that refuses entries.

Nothing wakes the agent about a position it holds (a move, a game's start, the close): positions are held until they settle, so there is nothing to decide about one. Until 2026-12-03, a held side moving `schedule.trigger_move` (8 points) and a held market `schedule.close_warning_hours` (2) from its close woke it; both settings went with the sales. News about a held market's entities still wakes it, for the event's other markets.

**An episode** starts from a short brief:
- **YOUR BOOK**: equity against the start, cash, and each position. A position shows its book (EDGE CORE with its model, or the agent's own), the price paid, the bid now, the unrealized P&L, the payout if right, the close, the probabilities at entry and now, the model's current view and the thesis; each is marked as held until it settles.
- **LIMITS**, as code enforces them now: the day's P&L, whether entries are allowed, deployable cash, positions, orders left, any breaker pause, the envelope, the sizing, and the entry rules.
- **A SUBJECT section**: either a market in full (its rules, prices, the model, and the latest news of its first two entities), or an entity with its markets (held first, then busiest) and its news.
- **An ALSO line** for each other market the observations name.

Then come the steps, each a JSON object under a grammar: a tool call, or the answer. The tools are read-only:

| Tool | What it returns |
| --- | --- |
| `book` | the brief's book and limits again |
| `find_markets` | the universe by words, category and closing window |
| `market` | one market in full: rules, both sides' prices, Kalshi's order book, the event's other markets, the model's fair value and inputs, and the calibration cell |
| `model` | what the models know: for games, the books' lines and the game's state; for temperatures, the ensemble, NWS and the station's reading; for levels, the spot price and its volatility |
| `price_history` | Kalshi's candles over 1–336 hours |
| `news` | items about a market (through its entities), an entity, or the whole market |
| `item` | one news item in full |
| `past_decisions` | the bot's last decisions on a market, and its settlements |
| `calendar` | scheduled macro releases |
| `history` | the market's history from the history store |
| `research` | web research on one question, offered to P2 and P3 episodes only |

Per-priority limits (steps, seconds, thinking tokens) are in `agent.limits`, as in the other bots.

**Its answer** has `decisions`, buys only, plus the shared watches, notes and reply. Each decision gives, in this order (the model writes the fields in order, so its reasoning comes before its side):
- the ticker;
- the thesis and the evidence;
- **`p_yes` and `p_no`, its probabilities that the market resolves Yes and No**, each named by its side, adding to 1;
- the side (`outcome`) to buy: the one whose own probability beats its price (Yes when `p_yes` is above the Yes price, No when `p_no` is above the No price);
- `max_price`;
- the conviction, 1–10.

Since prompt v4 (2026-12-03) there is no action, horizon, take-profit or stop: every decision is a buy, and every position is held until it settles or the cut-loss rule sells it (*Held to settlement, unless lost*, above). Prompt v5 (2026-12-08) tells it about the rule, and its book gives the rule's thresholds in force.

Why both probabilities (2026-12-03, prompt v3). With one probability, of its own side, and the side written before the reasoning (v1), one decision argued "the model prices 97.8% Yes; buy Yes at 83¢" and answered a No buy at 97.8%, which the edge check read as an 80¢ edge; 3 of the first 24 agent buys had their sides swapped. The brief also gave Kalshi's No sub-title as the meaning of No, and that sub-title repeats the Yes one in almost every market ("Yes = $51,900 or above; No = $51,900 or above"); it now says No wins exactly when Yes doesn't. With `p_yes` alone and the reasoning first (v2), the model wrote "my p_yes for No is 66%" on its No positions. So a decision now states both numbers, each named by its side, and code checks them against each other and against the side: a slip in any one field contradicts the others.

The guards, in order: normalization drops a buy whose `p_yes` and `p_no` don't add to 1 (within 3 points); the entry check *The side* refuses a buy whose probability makes the other side the cheap one; then the edge check.

`normalizePredictionDecisions` (`@mb/prediction-core/agent`) checks the answer:
- It bounds every number: `p_yes` and `p_no` 0.01–0.99, conviction 1–10, a max price within 0.01–0.99.
- It keeps the first decision per market (either side).
- It drops:
  - unknown markets;
  - a decision on a market already held, on either side: the position waits for its settlement.
- It drops a buy whose `p_yes` and `p_no` don't add to 1 (within 3 points): its side is unclear.
- It allows at most 4 buys.
- It adds each decision's `probability`, of its own side (`p_yes` for Yes, `p_no` for No): what the execution path checks and sizes.

**Acting** (`agent/act.ts`). Buys run by conviction. Each must pass, in turn:
1. the breakers' pause;
2. the agent's **envelope**: 30 entries a day, 8 an hour, 30 of its own open positions, one action per market per 30 minutes (the shared envelope's stop-out and flip rules never fire: the agent doesn't sell);
3. the execution path: the side check, an edge of at least 5¢ against the probability of the side bought, sized by Kelly × conviction.

**Owner questions** are read-only: nothing decided in one is acted on.

Every decision has `trigger_kind: "agent"` and links its episode and the news items that woke it. The prompt (`prediction-agent-v4`) asks for:
- calibrated probabilities that start from the market's price;
- action only on evidence the price hasn't absorbed;
- buying only what it would hold to settlement, since nothing but the cut-loss rule sells;
- reading the rules;
- never stacking the markets of one event.

Everything from outside is fenced as untrusted data.

**Where to see it**: the Agent page (the live model feed, episodes, watches, notes, *Ask the agent* and *Wake the agent*), the Live page's feed, the decisions linked from the Markets and Trades pages, and the heartbeat's `agent` block.

## News engine (the wire)

The shared news engine (`@mb/wire`: the pipeline, clustering, severity, the dossier and the trigger gates; [STOCK.md](STOCK.md#news-engine-the-wire)), with this bot's catalog, lexicon and policy (`src/wire`).

**The bot's symbols are entities, not tickers** (`wire/entities.ts`):

| Kind | Example |
| --- | --- |
| team | `team:nfl:kc` |
| person | `person:donald-trump` |
| city | `city:den` |
| asset | `asset:btc` |
| org | `org:fed` |
| topic | `topic:strait-of-hormuz` |

They are read from each market's own text: its title, sub-titles, event title, series and rules. The entity parser finds:
- **Teams**: in the major US leagues, by Kalshi's team names, from the league's table. In other sports, from both sides of "the A vs B … game".
- **People**: a player before a stat, a winner, a name in a question, a sub-title that is a name, and a hand-written list (Trump, "the President", …).
- **Cities**: from the rules' weather station.
- **Assets, organizations and topics**: by series or title.

`EntityIndex`, rebuilt from the universe on every refresh, keeps each entity's aliases and its markets. Head-to-head events of up to three markets (a tennis match, a fight, a soccer game) share their entities. An alias two entities share (say "Giants" or "Johnson") tags neither. A city's name counts only in a weather story: "Miami" in a sports headline is the team.

The engine's symbol sets:
- **held**: the entities of held markets;
- **focus**: the entities of the agent's watched markets;
- **universe**: everything else.

An item that names none of them and isn't market-wide is dropped as irrelevant.

**The lexicon** (`wire/lexicon.ts`) finds the index's entities in a text as whole words, and assigns a category by rules tested in order, most specific first. The categories with their severity bases (`@mb/prediction-core/wire`):

| Base | Categories |
| --- | --- |
| 80 | `injury`, `election_result` |
| 70 | `legal_ruling`, `suspension` |
| 65 | `lineup` |
| 60 | `game_result`, `policy_statement` |
| 55 | `macro_release`, `weather_alert` |
| 50 | `trade_signing`, `coaching_change`, `poll` |
| 45 | `forecast_change`, `line_move` |
| 40 | `odds_swing`, `venue_outage`, `award` |
| 35 | `launch` |
| 30 | `entertainment`, `sentiment_spike` |
| 20 | `venue_status` |
| 10 | `general` |

Definitive wording raises the base:
- an injury that rules a player out, or puts him on injured reserve, starts at 90;
- a projected or called election result at 90;
- a Supreme Court ruling at 80.

Market-wide news matters to every holding, whatever its entities: the Fed, CPI, jobs reports, a government shutdown, national emergencies.

**The policy** (`wire/policy.ts`). It turns an item into candidates; the agent sees every candidate through the policy's observe hook. Kalshi trades around the clock, so there is no session gate. There is no emergency action either: exits are the agent's and the core's. The rules:

- **`held_game_start`**: a held team's game started (ESPN's scoreboards) → review.
- **`held_event`**: an entity of a held market at review severity, in a category that settles or moves markets (injury, lineup, suspension, ruling, game result, election result) → review; at critical severity, also a Discord alert.
- **`held_news`**: other news about an entity of a held market, at review severity or in any category but `general` → review.
- **`entry_event`**: one to three entities not held, at evaluate severity, in an entry category (injury, lineup, suspension, poll, ruling, policy statement, macro release, forecast change, election result, award, entertainment) → evaluate.
- **`market_news`**: a market-wide item at critical severity while anything is held → market review.
- **`venue_outage`**: Alpaca's status page reporting an incident at review severity while anything is held → alert only.
- **Context only, never a trigger**: odds swings, attention spikes and calendar entries. (`held_shock`, a review for a price anomaly on a held entity, has no anomaly source in this catalog, so it never fires.)

The shared gates then decide as in the other bots: the mode, freshness, confirmation for entries, a 30-minute cooldown per symbol, and the caps of 6 an hour and 60 a day (`wire.max_event_cycles_per_hour`, `_per_day`).

**Sources.** 63 run in production, all free, none needing a key; each is isolated, so a broken one only degrades itself (`wire/catalog.ts`, `wire/sources/`):

| Area | Sources |
| --- | --- |
| Government and macro (mostly tier 1) | The shared catalog's White House, DOJ, OFAC and Fed feeds, Truth Social (the trumpstruth.org mirror), the ForexFactory calendar, the ECB, the Bank of England and the Bank of Japan, BLS and FRED release actuals; the Supreme Court's slip opinions; AAA's national gas average, the settlement source of `KXAAAGAS*` (12 sources) |
| Politics (tiers 2–3) | Politico, The Hill, NPR Politics and Axios RSS; Bluesky: 18 outlets, election desks and trades, keyword-filtered (5) |
| Prediction markets | Polymarket's politics, elections and Fed markets; Kalshi's Fed, 2028 nomination and payrolls series: `odds_swing` items, context only (2) |
| Sports | ESPN's league news for 17 leagues and tours (NFL, college football, NBA, men's and women's college basketball, NHL, MLB, MLS, Premier League, La Liga, Champions League, Liga MX, UFC, PGA, ATP, WTA, F1); ESPN's scoreboards for leagues with tracked teams (game starts, finals, and `line_move` when DraftKings' moneyline moves 5 points within 6 hours of a game); RotoWire player news (NFL, NBA, NHL, MLB, soccer, college football, college basketball); CBS Sports, Yahoo Sports and HLTV RSS (28) |
| Weather | NWS active alerts at each tracked city's station; the National Hurricane Center's Atlantic and Pacific RSS (3) |
| Entertainment | Variety, The Hollywood Reporter, Deadline and Billboard RSS; Rotten Tomatoes' score for each film in an open `KXRT` market (plain HTML: the page's JSON-LD); Netflix's weekly global Top 10 (6) |
| Science and tech | The Verge, TechCrunch and Ars Technica RSS; Launch Library 2 (4) |
| Venue | Alpaca's status page (1) |
| Per entity (tier 3) | Google News search for each held or watched entity's name; Wikipedia pageview spikes for held and watched people and teams (2) |

Left out on purpose:
- the SEC feeds: the shared SEC rate limit is split between the other two bots, and filings don't move these markets;
- Kalshi's status page, which didn't answer;
- ESPN's NASCAR news, which was empty;
- The Odds API, whose credits belong to the sports model.

The catalog also has `nws:forecasts`, which would report a city's forecast high moving 2°F within 12 hours as `forecast_change`. It needs the weather model's forecast readings, which the models don't expose yet, so it isn't running (the contract snapshot lists it).

## Live stream

The engine runs the shared authenticated WebSocket server (`/v1/stream`) plus `/healthz` and `/readyz`, published on `127.0.0.1:8791`; Caddy terminates TLS for `engine.predictionmarketbot.app`. Tokens, replay, pings, the Origin allowlist (`PREDICTION_STREAM_ALLOWED_ORIGINS`) and the limits all work as in [STOCK.md](STOCK.md#live-stream).

The bot's own events (`@mb/prediction-core/events`):

| Event | When |
| --- | --- |
| `market.ticker` | a watched market's quote changed (not stored) |
| `market.universe` | the universe was rebuilt |
| `model.edge` | what the core saw (owner-only) |
| `ai.decision.proposed`, `risk.checked`, `decision.result` | each decision |
| `order.submitted`, `.updated`, `.filled`, `.canceled`, `.rejected` | each order |
| `position.opened`, `.closed`, `.settled` | each position |
| `summary.periodic` | every 30 minutes |
| `daily.stats` | the day's record |

The shared events (engine, wire, agent, the model feed, commands, errors, alerts) work as in the other bots. Only commands and errors are owner-only: it is paper money, so public viewers see the amounts.

## Data model (MongoDB, database `predictionmarketbot`)

| Collection | Contents |
| --- | --- |
| `settings`, `engine_state`, `engine_lease`, `events`, `commands`, `audit_log`, `notifications` | as in the other bots |
| `markets` | the universe: one document per market. Its prices, volume, open interest, close, category, tags, event title, rules, entities, whether it is tradable and why not, the model's fair value and the better side's edge, and the result once settled. TTL: a week after the close |
| `decisions` | each requested action: the decider, the model or episode, the probability, the market's price, the edge, every check, and what happened |
| `orders` | every Alpaca order (`pmb-` client ids), synced; a refused order is kept under its client id with Alpaca's message |
| `position_plans` | per market and side: the book (`core` or `agent`), the model, the probabilities at entry and now, the entry price, the take-profit and stop (always null since 2026-12-03), the thesis, the close, and the agent's last review |
| `settlements` | each resolved position: the result, won or lost, contracts, cost, fees, payout, P&L, and when Alpaca's cash caught up |
| `forecasts` | every probability acted on, the market's Yes midpoint then, the result, and both Brier scores |
| `daily_stats` | the New York day: equity, P&L, fills, settlements won and lost, fees, by category and by book, the best and worst market |
| `cache` | what the website shows, and small state:<br>• `alpaca:account` (the account, positions and held view)<br>• `alpaca:history:<range>`<br>• `chart:<ticker>`<br>• `calibration`<br>• `engine:day_start:<day>`<br>• the Odds API feed's daily spend and last pulls (`feeds:odds-api:*`) |
| `wire_items`, `wire_triggers` | news items with their entities, and every trigger candidate with the gate that passed or stopped it (TTL `wire.retention_days`, 30) |
| `agent_episodes`, `agent_watches`, `agent_notes` | the agent's episodes (14-day TTL), watches and notes |
| `ai_calls`, `search_usage`, `login_attempts`, `web_bans`, `auth_*` | as in the other bots |

**The history store** (`prediction_history`, `@mb/history`, the same migrations as the other bots):
- `bars_1m`: the watch set's 1-minute bars of each market's Yes midpoint (source `kalshi`). The `kalshi_minute` job backfills them from Kalshi's 1-minute candles for held and recently traded markets: up to 7 days back, three days a request, at most one request every 2 seconds, then every half hour what came since.
- the news archive (`news_items`, `news_triggers`) and the news moves;
- the agent's episodes, in full.

`history-backup` dumps its news archive nightly with the other bots' ([SERVER.md §6.4](SERVER.md#64-the-history-stores-volume-and-backups)).

## Settings

Live settings change only through the audited `settings.update` command, from Admin (`@mb/prediction-core/settings`; [AGENTS.md](../AGENTS.md) rule 3). The defaults are the owner's "risky" profile:

| Section | Defaults |
| --- | --- |
| `account` | `starting_capital` $10,000 (first boot: `PREDICTION_STARTING_CAPITAL`) |
| `risk` | `kelly_fraction` 0.5; `max_position_pct` 10, `max_event_pct` 20, `max_category_pct` 60; `max_open_positions` 60; `cash_reserve_pct` 5; `max_daily_loss_pct` 20; `max_book_take_pct` 50; `min_price` / `max_price` 0.04 / 0.96; `max_spread` 0.06; `min_minutes_to_close` 15, `max_days_to_close` 60; `quote_tolerance` 0.02; `min_order_usd` 5; `max_orders_per_day` 200; `reentry_cooldown_minutes` 60 |
| `edge` (dollars per contract, after the fee) | `core_min` 0.04, `agent_min` 0.05, `review_above` 0.15 (`exit` went on 2026-12-03 with the core's sales) |
| `exit` (the cut-loss rule, since 2026-12-08) | `cut_losses` on; `max_bid` 0.15; `max_share_of_cost` 0.5; `min_recovery` 0.03; `confirm_minutes` 3 |
| `core` | `enabled`; `models` sports and levels (weather scores first); `min_confidence` 0.6; `max_positions` 40; `skill_gate` on, `skill_window` 200, `skill_min_forecasts` 100 |
| `models.sports` | `enabled`; `in_play_entries` off; `leagues` NFL, college football, NBA, men's college basketball, NHL, MLB, Premier League, La Liga, Champions League, MLS; `spreads_and_totals` on; `odds_api_daily_credits` 16 |
| `models.weather` | `enabled`; `min_kernel_sd` 1.5 °F |
| `models.levels` | `enabled`; `crypto_vol_floor_pct` 25, `index_vol_floor_pct` 8; `index_entries` off (the S&P 500 and Nasdaq-100 score first) |
| `universe` | `categories` (above); `min_volume_24h` 200, `min_open_interest` 1,000; `refresh_minutes` 10; `watch_size` 600 |
| `schedule` | `digest_hours` 3 (`trigger_move` and `close_warning_hours` went on 2026-12-03 with the wake-ups about held positions) |
| `wire` | as in the other bots, except the caps of 6 an hour and 60 a day; no `emergency_action` and no scan settings |
| `agent` | the shared section: `level` on; the local model; per-priority limits (P0 4 steps / 60 s, P1 6 / 120 s, P2 8 / 240 s with 1,024 thinking tokens, P3 12 / 600 s with 2,048); `wake_cooldown_minutes` 10; `sweep_minutes` 120; the envelope (30 entries a day, 8 an hour, 30 open, 30 minutes per market, 6 h after a stop, 2 h flip); `public_thinking` off |

The schema also checks the settings against each other:
- `min_price` below `max_price`;
- the position cap within the event cap, and the event cap within the category cap;
- `review_above` above `core_min`;
- `skill_min_forecasts` no larger than `skill_window`;
- no duplicate categories, leagues or models.

## Testing

**Engine** (in-memory MongoDB):
- **The fakes**:
  - a fake Alpaca paper account for event contracts (`test/helpers/broker.ts`): limit orders only, whole contracts, the outcome rules and Alpaca's 403 for the other side, fills at the touch ignoring depth, `ioc` and `fok` rejected as Alpaca does, the stock market's clock, settlement with a late payout activity;
  - an in-memory Kalshi (`test/helpers/kalshi.ts`).
- **The clients**: the Alpaca client against the probe's payloads; the Kalshi client and parsers against real payloads captured on 2026-12-02.
- **The trading core**: the universe and its filters, the watch set and bars, execution (every entry check, sizing, the owner's sales and the cut-loss rule's and the refusal of any other, cancel, resting fills), the cut-loss rule (its verdict, the confirmation, Alpaca's bid, no re-entry), risk, order sync, settlement and cash reconciliation, the forecast ledger and the skill gate, maintenance, the calibration table, site data, and the history backfill.
- **The models**: each one against real ESPN, Odds API, Open-Meteo, NWS, Kraken and Yahoo payloads, on real Kalshi markets: team matching, de-vig, spreads, totals and the soccer Poisson, the weather brackets with observations, the lognormal and its inputs, `distrustFar`, and the edge core's passes.
- **The agent**: acting on its answer, what wakes it, the brief and the tools.
- **The news engine**: the entity parser on real Kalshi markets and the index, the lexicon, the policy, and every source parser on saved payloads.
- **The engine itself**, driven by commands.
- **Contract snapshots** under `contracts/prediction/` ([contracts/README.md](../contracts/README.md)).

**Core** (`packages/prediction-core`): settings, commands, stream tokens, markets and Kalshi's book, the agent's decisions, FIFO P&L, and every model's arithmetic.

**Dashboard**: formatting, results, the settings sections (each setting exactly one field), and site metadata.

## Known limitations and risks

- **Alpaca's event-contract API was one day old at launch.** The data endpoints have no reference documentation, and the shapes come from the guide and the read-only probe of 2026-12-02. Things to watch on the first orders:
  - the order and position shapes;
  - whether `trade_updates` carries their fills (it does, but without the order's side: see *The engine's loops*);
  - the settlement activity's type (logged on first sight);
  - whether paper charges the fees;
  - the price tick.

  Every parser tolerates extra and missing fields, and every refusal is kept with Alpaca's message.
- **Settlement lag.** Alpaca pays a payout up to 24 hours after the market settles. The books use Kalshi's result at once and count the payout as pending, so the dashboard's cash and equity can lead Alpaca's for a day. A payout that never shows up stops counting after 3 days. The agent's drawdown breaker is the exception: it reads Alpaca's equity without the pending payouts (`agentAccount` in `agent/book.ts`), so many winning positions settling at once can look like a drawdown until Alpaca pays.
- **Paper fills are generous**: no depth and no queue. The book-take cap keeps sizes within what Kalshi's book shows, but slippage on fast markets is still understated. Fills use Alpaca's quote, which the bot checks against Kalshi's (2¢) before each order.
- **The model server is shared.** It has four slots, one per bot and one for the news summaries: about 65 tokens a second for a single stream, less when several run. At busy times the slow-model breaker (35 tokens a second) can pause the agent's entries; it lifts by itself.
- **Model risk.** A wrong mapping, such as the wrong game or the wrong station, prices the wrong question. The mitigations:
  - strict matching: both teams and the date, the station's code in the rules;
  - lower confidence for anything stale or far from the market;
  - the agent's review of edges over 15¢;
  - the skill gate, though it only acts after 100 scored forecasts.

  Weather, the least proven model, only scores at launch.
- **Risky settings lose money fast when a model is wrong.** Half Kelly on a miscalibrated model is the classic way to halve an account. The brakes are the skill gate, the 20% daily loss stop and the 20% drawdown breaker.
- **Free sources can change or vanish.**
  - ESPN's API is unofficial and answers 403 to some User-Agents; the engine's own is accepted.
  - Yahoo needs a browser-like User-Agent.
  - Kalshi's public rate limits aren't published: the client paces itself to 5 requests a second for everything, the universe, quotes, settlement, charts, the calibration and the backfill. It backs off on 429 and 5xx, honoring `Retry-After`.
  - The Odds API's free plan has 500 credits a month. Its real cost per pull has not been checked against a live pull yet: the key's only check listed the sports, which costs nothing. The feed reads the cost from each answer's headers and stops at its daily cap.
- **One Alpaca rate limit**: 200 requests a minute per account, trading and data alike. The client stays under 170. Prices come from Kalshi, so at rest the bot uses far fewer: the account and positions every 15 seconds and the order sync every minute; each order adds a handful (the account, positions, open orders, Alpaca's listing and quote, the order and its status).
- **Holding to settlement puts a position's whole cost at risk.** The cut-loss rule recovers something only from a position bought dear that slides; a long shot is worth nothing to sell by the time its market rules it out, so a wrong long shot loses all it cost. The brakes are on the way in: the edge after costs, the skill gate, the sizing caps and the breakers.
- **The cut-loss rule's thresholds rest on five trading days.** The replay behind them covers 67 core positions over Dec 3–7, many on the same few events. It also assumes the whole position sells at the bid; on a thin book Alpaca's paper fills do, but a live sale wouldn't.
- **The kill switch's liquidation** sells at the bid, filled within 8 seconds or cancelled: on a thin book, part of a position may not sell; outside Alpaca's hours, nothing sells until the open.
- **No in-play models.** Live games are left alone by default.

## Where the build differs from the plan

The plan ([plans/PREDICTION.md](plans/PREDICTION.md)) was written before the code; as built:

- **Weather doesn't trade by default.** `core.models` lists the models the core trades; weather records shadow forecasts to be scored first. The plan had all three models trading.
- **The calibration table is shown to the agent, never used to adjust a model.** The plan had a fair value far from its bucket lowering the model's confidence. Instead, `distrustFar` cuts the confidence of any value 30 points or more from the live price.
- **Weather's kernel width is a setting**, widened with lead time, not each station's error learned from the bot's history. Weather recentres 75% of the way toward NWS, with an observation nowcast.
- **Levels**: crypto volatility is the larger of a day's 5-minute and a month's hourly volatility. Gold, silver and WTI are left out.
- **The Odds API** covers only the leagues ESPN shows no lines for. Polymarket isn't a sports input; it appears only as a politics and Fed odds-swing news source.
- **The agent's tools**: the plan's `odds`, `scoreboard` and `weather` became one `model` tool, and the agent has no `dossier` or `past_news` tool. The system prompt (`prediction-agent-v1`) points the agent at the `model` tool for all three (it named the plan's tools in the first build; fixed before go-live). Its answer has no resting-order expiry, so every agent buy is immediate.
- **Settings names**:
  - `core.min_edge`, `agent.min_edge` and `core.exit_edge` became `edge.core_min`, `edge.agent_min` and `edge.exit`;
  - `sports.in_play_entries` became `models.sports.in_play_entries`;
  - new settings: `edge.review_above`, `risk.quote_tolerance`, `min_order_usd`, `max_orders_per_day`, `reentry_cooldown_minutes`, `core.max_positions` and `core.skill_min_forecasts`.
- **Wake-ups**: the price-move check runs on the 15-second quote poll (the plan had 5 seconds). News priorities come from the shared `newsObservations`: every review of a held subject is P0, including news below review severity and a held game's start, and a critical market-wide item while holding is P0 too. The plan had held news below review severity as P1. (`RULE_PRIORITY` in `wire/policy.ts` lists other priorities but isn't used.)
- **Rotten Tomatoes** is read from the film page's JSON-LD over plain HTTP, not through the headless scraper. `forecast_change` items from the weather model aren't wired yet (above).
- **Scoring runs as markets settle**, each minute, not nightly; only the calibration table is nightly.
