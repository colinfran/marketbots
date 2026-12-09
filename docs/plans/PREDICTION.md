# Plan: PredictionMarketBot, a third bot for prediction markets

Status: **built and live, 2026-12-03** (approved 2026-12-02 ~23:30 PT; see *As built* and *Progress*). Already done tonight at the owner's request: the bot's section in `.env` (secrets generated; the owner added the new paper account's keys and The Odds API key), Caddy's three new sites (installed by the owner; certificates valid, 502 until the containers run), and a read-only probe of the new paper account and Alpaca's event-contract data (§1). §16 lists the decisions, each with the default the build will use unless the owner says otherwise. §17 lists what the owner provides.

Researched from Alpaca's launch post, guide, FAQ and changelog (all dated 2026-12-02), Alpaca's MCP server repo, Kalshi's public API (probed 2026-12-02: the whole open-market list, order books, candles, trades, settled markets), ESPN's, Polymarket's, Open-Meteo's, NWS's and Kraken's public APIs (probed the same night), and this repo (three read-only surveys: the stock engine, the dashboards and landing page, the shared packages and infrastructure). Sources at the end.

## Progress (the build, as it happens; resume from the first unticked item)

Ticked only when the work is committed (or, for server steps, done and verified). The order follows §14.

- [x] Plan approved (2026-12-02 ~23:30 PT); the probe of the new paper account (§1); the calibration study (§3.4)
- [x] Server, before the build: `.env` PREDICTION section (owner added the Alpaca and Odds API keys), Caddy's three sites (owner installed; certificates valid)
- [x] Step 1, platform for a third bot: ESLint boundaries, `mb-env`, root scripts, scraper queue 24 (commit 4a8caa6)
- [x] Step 2, `@mb/prediction-core` (commit 1cba661)
- [x] Step 9a, stack config and docs: compose, smoke file, `init.js`, `.env.example`, engine Dockerfiles, README / AGENTS / ARCHITECTURE / SERVER tables (commit d05695b)
- [x] Step 10a, server (2026-12-02 23:47–23:52 PT, between episodes): `mongo` recreated + `init.js` (prediction users and role); `history` recreated + `prediction_history` created; `llm` with four slots (65 tok/s, GPU memory unchanged)
- [x] Steps 3–6, `apps/prediction-engine`: trading core, news engine (63 sources), models and feeds; `core.models` added (weather records forecasts before it trades) (commit 9d98e3b)
- [x] Step 7, the agent layer (`src/agent/*`: prompt, tools, observations, execution adapter, contract snapshots) (commit 9d98e3b)
- [x] Step 8, `apps/prediction-web` and the About-page links in the other two dashboards (commit 5bc90ed; deployed by the commit, shows the engine offline until step 10b)
- [x] Step 11a, the landing page: third card, mark, color, the animation with three engines (commit 6d1f17d; live on Vercel at the push, step 11b)
- [x] Whole-repo gate: typecheck, test (1,617 tests, from 1,282), lint, build, all green, no warnings; crypto and stock contract snapshots unchanged; autodeploy with prediction-web (commit 5bc90ed)
- [x] Step 9b, boot test with `compose.smoke.yml`: healthy; 2,999 tradable markets, 548 priced by the models within 3 minutes. Also: the owner asked for a new robot mark (commit 857cdf1)
- [x] Step 10b, go live (2026-12-03 00:37 PT): the engine, the dashboard, the scraper (queue 24); https://predictionmarketbot.app and its stream live; the first paper orders taught two things (§ As built): Alpaca's paper rejects `ioc`, and leaves every order pending outside the stock market's hours (commits fa6fdba, 9dc8591, 2274a3e)
- [x] Step 11b, `docs/PREDICTION.md` (the design doc), SERVER.md §12 (the third bot's runbook), contracts/README.md (commit 9dc8591)
- [x] Push `main` (2026-12-03 ~01:20 PT): GitHub's CI green; Vercel deployed the landing page with the third bot
- [x] At the US open (9:30 ET, 6:30 PT): paper orders fill in Alpaca's hours. From 9:30 to 9:45 ET, 13 of 14 buys filled, in a median of 0.07 s (§ As built, 2); the check turned up the stream's missing side (§ As built, 3), fixed
- [x] Step 12, *As built* in this plan, and the morning note (in the conversation: what was verified, what waits on the Discord webhook)

## As built (2026-12-03, overnight)

Everything in §0–§14 was built as planned, in the order of §14, with these differences and discoveries. The bot's design as it runs is [docs/PREDICTION.md](../PREDICTION.md) (its last section lists where the code differs from this plan); its runbook is [SERVER.md §12](../SERVER.md#12-predictionmarketbot-the-third-bot).

**Live**: https://predictionmarketbot.app (dashboard), `wss://engine.predictionmarketbot.app/v1/stream`, the engine on 127.0.0.1:8791, the dashboard on 3103. The paper account reads $10,000. The universe: ~150,800 open Kalshi markets, of which ~89,800 are combos (never traded) and ~2,950 pass the filters (the rest: one-sided books 17.9k, spreads over 6¢ 16.9k, thin 12.3k, closing beyond 60 days 8.5k, priced outside 4–96¢ 2.5k). About 550 are priced by the models within minutes of a start; the sportsbook model sits within 1–3¢ of Kalshi on NFL games, as an efficient market should.

**What the first real paper orders showed** (2026-12-03, 3:39–4:00 am New York time):
1. **Alpaca's paper simulator rejects `ioc` and `fok` on event contracts** within milliseconds and with no reason, though its docs list them (the first order, 18 HOU4 Yes at the 42¢ ask, and probes). `day`, `gtc` and `gtd` are accepted. So the engine sends a `day` limit at the touch, waits 8 s, and cancels what's left.
2. **Outside the stock market's hours nothing fills**: a 1-contract buy at the ask of the busiest market (KC–LAR, 10,000 contracts offered) stayed `pending_new` for 90 s, and so did every other order. Alpaca's clock said the market was closed. So `risk.alpaca_hours_only` (on) sends no order while the stock market is closed: the core keeps pricing, exits wait for the open, the agent is told. **Verified at the open** (9:30–9:45 ET): 13 of 14 buys filled, 12 within 0.2 s and one in 3 s, each at its limit or better. The 14th, a core buy at 61¢, was cancelled after 8 s because the price had moved. All 3 sales filled. So paper works orders in the stock market's hours only; the setting stays on.
3. **Alpaca's `trade_updates` stream carries event-contract fills, but its orders don't name their side** (`event_outcome` is missing), and the fill arrives within milliseconds, before the execution path saves its order. The stream's copy was saved first, guessed Yes, and the side was then never corrected (it was set only on insert). So every No order of the first morning was booked as Yes; Alpaca held the right sides. Fixed: the engine remembers the side of each order it sends, and the side Alpaca's REST copy names is always written, so the first sync after the deploy corrected the morning's records.
4. **The agent swapped the sides; fixed at the owner's request** (prompt v3). One decision argued "the model prices 97.8% Yes; buy Yes at 83¢", then answered No with 97.8%. The edge check saw an 80¢ edge on No at 16¢ and bought 219 No; the agent sold them minutes later at 1¢ (−$41.61). Three causes, three fixes:
   - The brief printed Kalshi's No sub-title as the meaning of No, and it repeats the Yes one in 6,743 of 6,769 markets ("Yes = $51,900 or above; No = $51,900 or above"). The brief now says No wins exactly when Yes doesn't.
   - The agent stated one probability, of its own side, while every price and model figure it reads is of Yes. It now states both, `p_yes` and `p_no`, each named by its side; code checks they add to 1 and takes the one of the side traded.
   - The side came before the reasoning in the answer, and the model writes the fields in order. The thesis now comes first, then `p_yes`, then the side.
   - And a backstop: the entry check *The side* refuses a buy whose probability makes the other side the cheap one.
   - Tried first with `p_yes` alone (prompt v2, from 10:20 ET): the first answers had the reasoning first and `p_yes` right on a Yes position, yet named the side No for its hold, and wrote "my p_yes for No is 66%" on three No positions (all holds; nothing traded). So the model slips on single fields; hence both numbers, checked against each other (v3). A sale, an exit change or a hold also acts on the side held, whatever side it names (a market has only one).

**Decided during the build** (the owner's or within the plan's latitude):
- **Weather doesn't trade yet** (`core.models`, default sports and levels). On the first live data its biggest edges on the day's temperatures (Kalshi 72–78¢ against the model's 28%) were its own errors: the market sees the observed temperatures. It records its edges as forecasts, scored at resolution, never trades and wakes nobody, until the owner adds it to `core.models` (Admin) once Analytics shows it beats the market.
- **A new robot mark** at the owner's request: a dome-headed robot with a visor, black and white like the other two.
- **The scraper's queue** is 24 (8 per caller), redeployed at go-live.
- **Bigger, riskier purchases** (the owner, 2026-12-03 10:59 ET: "I shouldn't see purchases under $100"). Most of the first morning's small buys were capped by thin Kalshi books (the bot took at most 50% of what was shown) or by the per-event cap, not by Kelly. Live settings v3, by the audited `settings.update`: `risk.min_order_usd` 5 → 100, `max_book_take_pct` 50 → 100, `kelly_fraction` 0.5 → 0.75, `max_position_pct` 10 → 15, `max_event_pct` 20 → 30. `DEFAULT_SETTINGS` is unchanged.
- **Held to settlement: the bot never sells** (the owner, 2026-12-03, after the drawdown breaker: "you shouldn't sell for the prediction market, you should wait until the event is ended"). The S&P 500 and the Nasdaq-100 rallied against seven No positions on their 4 pm levels (two of them the first buys under settings v3, $764 and $786), and between 11:03 and 11:06 ET the core's exit rule sold them all at the bid: $1,822 lost ($1,997 with three Dogecoin sales in the same minutes), and the drawdown breaker tripped at 11:06 (the account 26.6% below its peak; the saved peak was $10,876 at 9:56). The rule sold even where its own model valued the position above the bid (No sold at 6¢ that it put at 17%). Since 12:19 ET (engine deploy) only the owner's *Sell* and the liquidating kill switch sell; then prompt v4: the agent only buys, nothing wakes it about a held position, and `edge.exit`, `schedule.trigger_move` and `schedule.close_warning_hours` went. [docs/PREDICTION.md](../PREDICTION.md), *Before 2026-12-08: held to settlement*.
- **Breakers lift after 24 h, in every bot** (the owner, 2026-12-03: "all the apps should resume 24 hours later if a breaker is triggered"). The drawdown pause on new entries (`@mb/agent`) lifts by itself 24 h after it tripped, as if the owner had resumed then: the drawdown counts afresh from the equity at that moment. Crypto's own drawdown halt (the kill switch the engine engages at `portfolio.max_drawdown_pct`, tripped the same morning at −26.96%) is released 24 h later too, trading resumes and the wallet's peak is reset to the equity then. A kill switch the owner engaged stays until the owner releases it. This bot's pause from 11:06 ET lifts at 11:06 ET on 2026-12-04.
- **Held to settlement, unless lost: the cut-loss rule** (the owner, 2026-12-08, the account down $7,414 after five trading days: "I don't think we should hold to the very end if it's clear the outcome isn't going to happen. We should pull out to try to get something out of it"). A position whose side is bid at 15¢ or less and at half its cost or less, with at least 3¢ a contract to recover after the fee, for 3 minutes in a row, is sold at Alpaca's bid, and its market is never bought again (`exit.*` settings, prompt v5). Replayed on Kalshi's minute prices for the 67 core positions of Dec 3–7, it came out about $4,800 ahead of holding and sold one later winner (−$85). The same data showed that Dec 3's sales hadn't cost anything: all seven positions lost at settlement, and the sales got back $808. The week's losses were in the buys: the S&P 500 and Nasdaq-100 level markets lost $16,291 while crypto made $8,915, $14,668 of the loss on Dec 7, when the volatility model bought both tails of each index. [docs/PREDICTION.md](../PREDICTION.md), *Held to settlement, unless lost*.
- **The S&P 500 and the Nasdaq-100 score first** (the owner, 2026-12-09, on the week's numbers). Held to settlement, the core's index positions won 3 of 26 (−$17,795) and its crypto ones 24 of 41 (+$7,504); on the index buys the volatility model said 40% on average, the market 32%, and 12% won. The skill gate would have stopped the model only after 100 scored forecasts, and it judged all of a model's markets together, so the index forecasts would in time have stopped the crypto trades too. Now `models.levels.index_entries` (off) keeps the core recording index forecasts without trading them, the gate judges each category on its own, and Analytics shows the model's crypto and index rows apart. The agent may still buy an index market on its own evidence. [docs/PREDICTION.md](../PREDICTION.md), *The indices score first*.

**Server, as done**: `.env`'s PREDICTION section (secrets generated by the build; the owner added the Alpaca and The Odds API keys), Caddy's three sites (installed by the owner), `mongo` recreated with the new users (`init.js`), `history` recreated and `prediction_history` created by hand, `llm` with four slots (65 tok/s single stream, GPU memory unchanged). The live bots' engines were not redeployed; their dashboards rebuilt on the commits that touched `@mb/ui`'s lockfile and their About pages. Tests: 1,282 → 1,620, all green.

**Known gaps** (left for later, none blocks trading): the Discord webhook (the owner's, in the morning); The Odds API's first live pull is unverified (watch the log for "odds api pulled"); the `nws:forecasts` news source needs a `forecastReadings()` on the models that wasn't built; news wake-ups use the shared priorities (a review of anything held is P0); Polymarket isn't a sports input; the weather model's kernel width isn't learned per station yet; gold, silver and WTI aren't priced.

## 0. Summary

- **What:** PredictionMarketBot trades Kalshi's Yes/No event contracts (sports, politics, economics, weather, entertainment, crypto and index levels) in its **own Alpaca paper account, started at $10,000**, through the same Trading API the stock bot uses. Dashboard at **predictionmarketbot.app**, live stream at `engine.predictionmarketbot.app`.
- **Same experience as the other two:** an always-on engine (`apps/prediction-engine`), its own Next.js dashboard (`apps/prediction-web`) with the same pages and owner sign-in, its own MongoDB database and users, its own history database, its own Discord channel, the agent on the local model, the live model feed, the news engine, Admin with audited settings, the journal and analytics. Built by copying the stock bot's skeleton (also Alpaca) and replacing what is stock-specific.
- **How it decides:** two deciders, as in the other bots. A rule-based **edge core** trades only where code can compute a fair probability: sportsbook consensus for games, weather ensembles for temperature markets, a volatility model for crypto and index levels. **The agent** handles everything news-driven (injuries, politics, rulings, releases, entertainment) and reviews what the core can't judge alone. Both state a probability for every trade; a **forecast ledger** scores each source against the market price after resolution (Brier score), and a model that stops beating the market stops trading by itself.
- **Risky, as asked:** half-Kelly sizing, up to 10% of equity per market and 20% per event, 60 open positions, entries from 4¢ of edge after fees. The 20% drawdown breaker the other bots have stays: it pauses new entries until the owner resumes them.
- **Honest paper results:** Alpaca's paper fills ignore order-book depth (any size fills at the best price). The bot reads Kalshi's real order book and never takes more than half the size shown at its price, so paper results stay close to what live trading could do.
- **The platform gets ready for a third bot** (ESLint boundaries, `mb-env`, compose, MongoDB and history users, a fourth model slot, the scraper's queue, deploys), with no behavior change for the live bots beyond a larger scraper queue. Their engines are not redeployed.
- **The landing page** gets a third card and a third engine in the "How they work" animation.

## 1. What Alpaca launched (2026-12-02)

Kalshi's event contracts in **paper trading only**, through the Trading API, the same keys and endpoints as stocks. Live trading "will follow", undated. No dashboard order entry yet (the dashboard can view, cancel and close).

**Market data** (base `https://data.alpaca.markets`, keyed like the rest of the data API). Only in the guide, with no API reference page or OpenAPI definition yet, so the response envelope and pagination are undocumented:

| Endpoint | Parameters shown |
| --- | --- |
| `GET /v1/event_contracts/series` | `exchanges=kalshi`, `categories`, `tags` |
| `GET /v1/event_contracts/events` | `series_symbols` |
| `GET /v1/event_contracts/contracts` | `event_symbols` |
| `GET /v1/event_contracts/latest/quotes` | `symbols`, `exchange` |
| `GET /v1/event_contracts/trades` | `symbols`, `exchange`, `start` |

No order book, bars, snapshots or WebSocket for event contracts, and "no historical data or pricing", only active and recently resolved markets. A contract carries `symbol` (Kalshi's market ticker, e.g. `KXNFL4QSPREAD-26NOV30CARTB-CAR11`), `event_symbol`, `title`, `subtitle`, `categories`, `tags`, `status`, `exchange_status`, `open_ts`, `close_ts`, `expected_resolution_ts`, `can_close_early`, `result`, `rules_primary`, `rules_secondary`, `contract_type: "binary"`.

**Orders** (`POST /v2/orders` on `paper-api.alpaca.markets`; get, list, replace, cancel and `DELETE /v2/positions` work as for other classes):

```json
{"symbol": "KXFED-26DEC-T4.00", "qty": "10", "side": "buy", "type": "limit",
 "limit_price": "0.65", "time_in_force": "day", "event_outcome": "yes"}
```

- `event_outcome` `yes` or `no` picks the side, on the same symbol: buy Yes, buy No, sell Yes, sell No. It is required on event contracts and refused on everything else.
- **Limit orders only**, `order_class` simple. No market, stop, bracket, OCO or trailing orders, so every exit is the engine's job (as for the stock bot's options).
- `time_in_force`: `day` (expires at the end of the calendar day in New York, weekends included), `gtc`, `ioc`, `fok`, `gtd` (with `expires_at`).
- Whole contracts only (`qty` a whole number), no `notional`, no extended hours. `limit_price` in dollars, 0.01–0.99.
- **Cash only, long only.** No margin and no shorting: "No" is bought, not sold short. You can't sell what you don't hold, and you can't hold both sides of one market or have an open order on the other side (`403`: *cannot open no while yes is held for this market*).
- Positions come back from `GET /v2/positions` with `asset_class: "event_contract"`, `exchange: "kalshi"` and `event_outcome`; Yes and No are both `long`.
- **Paper fills:** a buy fills at the lowest ask when its limit is at or above it, a sell at the highest bid; "the number of contracts shown at that price is ignored". A buy with no ask (or a sell with no bid) is rejected.
- **Settlement:** a winning contract pays $1.00, a losing one nothing (scalar markets pay a fraction). The position closes by itself; the payout arrives as a non-trade activity, up to 24 hours later.
- **Fees:** $0.02 per contract per side ($0.01 Kalshi, $0.01 Alpaca). The docs don't say whether paper charges them, so the bot always counts them (§4.6).
- Trading hours follow each market, not the stock market; trading stops when Kalshi closes the market before its resolution.

**The MCP server** (`alpacahq/alpaca-mcp-server`, latest v2.4.1 of 2026-11-04, 65+ tools) has **no event-contract tools yet**: its tools cover stocks, options, crypto, fixed income and the docs. It is generated from Alpaca's OpenAPI specs, so a later sync will likely add `event_outcome`. The bot doesn't need it: like the stock engine it calls the REST API itself, so every order goes through its own risk checks. Running the MCP server with the new paper keys could still help a developer session look at the account; that is optional and outside the bot.

**Verified with the bot's own keys** (a read-only probe, 2026-12-02 23:25 PT: GET requests only, no orders; the answers are kept as test fixtures):

- **The account**: `ACTIVE`, cash and equity **$10,000**, no positions, orders or activities. `buying_power` reads $20,000 (the stock margin multiplier of 2); event contracts are cash-only, so the bot sizes from `cash`.
- **Rate limit**: `X-Ratelimit-Limit: 200` a minute, on the trading and the data API alike (the stock bot's limit too, but on its own account).
- **Envelopes**: `{series: [...], next_page_token}`, `{events: [...], next_page_token}`, `{contracts: [...], next_page_token}`, up to `limit=1000` a page. Series carry `symbol`, `title`, `categories`, `tags`, `volume`, `updated_at`; events `symbol`, `series_symbol`, `title`, `subtitle` (e.g. *JAC vs BAL (Nov 5)*), with no status, so finished events come back too; contracts as the guide says, without prices.
- **Quotes** (`latest/quotes`): `{quotes: {SYMBOL: {ybp, ybs, yap, yas, nbp, nbs, nap, nas, t, x}}}`: the Yes and No sides' bid and ask prices and sizes (sizes fractional, as on Kalshi). They matched Kalshi's book to the cent.
- **Undocumented but working**: `snapshots` (`dailyBar`, `prevDailyBar`, `minuteBar`, `latestQuote`, `latestTrade`), `latest/trades`, and `bars` (`timeframe`, `start` required, paginated: hourly bars of the day before came back). No order book (`latest/orderbooks` is 404).
- **Trades**: `{trades: {SYMBOL: [{p, s, t, tks, x}]}, next_page_token}` (`tks`: the taker's side).
- **Coverage**: Alpaca lists **17,074 of Kalshi's 17,348 series**, which cover **60,999 of the 61,000** open non-combo markets.
- **The general assets list doesn't include them** (a detail, not a gap): Alpaca's `/v2/assets`, which the stock bot asks before a buy whether a symbol is tradable, returns nothing for `asset_class=event_contract` and 404 for a market's ticker. The event-contract API above is where markets live, so the bot asks `/v1/event_contracts/contracts` whether a market exists and is active instead.
- **The Odds API key** works: 74 sports in season, 500 credits left (listing the sports costs none).

**Still unknown** until the first orders: the order and position shapes for event contracts in practice, whether `trade_updates` carries their fills, the settlement activity's type name, whether paper charges the fees, and the price tick (whole cents in every quote seen). The first paper order is the bot's own, after go-live (§14); every parser is tolerant of extra and missing fields, and every rejection is logged with Alpaca's message.

## 2. What the market looks like (Kalshi's public API, 2026-12-02)

Alpaca lists Kalshi's markets, and Kalshi's own market data is public (no key): the whole open-market list, order books with depth, candles down to one minute, trades and settled markets with their results. That is far more than Alpaca's data endpoints, so the bot reads Kalshi for discovery, prices, depth and history, and Alpaca for the account, the orders and its quote right before each order (the price its paper fills use).

Open markets, excluding Kalshi's multi-leg "combo" markets (parlays; Alpaca's docs don't offer them and the bot leaves them out):

| Category | Open markets | Events | Contracts traded in 24 h | With a spread of 5¢ or less |
| --- | --- | --- | --- | --- |
| Sports | 35,521 | 5,396 | 25.2 M | 12,822 |
| Financials | 10,909 | 474 | 0.51 M | 557 |
| Crypto | 2,246 | 104 | 4.44 M | 290 |
| Entertainment | 3,313 | 394 | 0.76 M | 923 |
| Climate and Weather | 1,041 | 127 | 0.89 M | 435 |
| Politics | 1,267 | 343 | 0.69 M | 348 |
| Economics | 1,272 | 160 | 0.40 M | 278 |
| Commodities | 2,073 | 97 | 0.28 M | 378 |
| Elections | 1,815 | 369 | 0.13 M | 319 |
| Science and Technology | 674 | 85 | 0.27 M | 166 |
| Mentions | 858 | 60 | 0.05 M | 89 |
| **All** | **61,000** | | | |

- **Sports dominate**: football 13,943 markets, basketball 8,292, soccer 4,855, golf 1,972, chess 1,608, hockey 1,404, esports 1,191, tennis 856, MMA 378, motorsport 254, cricket, baseball (off-season), boxing. The busiest series in 24 h: PGA Tour (4.3 M contracts), DP World Tour (3.8 M), ITF tennis (3.3 M), NFL game winners (2.1 M), NFL spreads (1.1 M), NFL touchdown scorers, NFL totals, college football, CS2, UFC, NBA, college basketball, the Premier League.
- **Elsewhere**: Bitcoin's daily level (`KXBTCD`, 3.2 M), Bitcoin 15-minute (0.7 M), daily rain and city high temperatures (`KXRAIN`, `KXHIGHLAX`, `KXHIGHDEN`…), AAA gas prices (`KXAAAGASW`), Rotten Tomatoes scores (`KXRT`), YouTube views, politics weeklies (Hormuz, Suez), the 2028 nominations, Fed decisions (`KXFED`), CPI.
- **Horizons**: 674 markets close within 6 hours, 5,993 within a day, 30,897 within a week, 11,267 within a month, the rest later.
- **Prices** move in cents mostly (Kalshi quotes tenths of a cent between 1¢ and 99¢ on some markets; Alpaca's docs show whole cents).
- **Liquidity** is real on the busy markets: the NFL game we sampled had 2,400–295,000 contracts resting at each of the top five Yes prices.

## 3. Where an edge can come from

Prediction markets are close to efficient on busy questions; an edge needs either information the price hasn't absorbed yet (news, which the agent reads) or a model that prices a question better than the crowd. What the bot can compute:

### 3.1 Sports: the sportsbook consensus

Sportsbooks set sharp lines on games; a Kalshi game-winner price that differs from the de-vigged book probability by more than fees is the classic cross-market edge.

- **ESPN's public scoreboards** carry DraftKings' moneyline, spread and total for NFL, college football and soccer (all 14 NFL games, all 4 college games and all 8 Premier League games on 12-02), with no key. They showed no lines for NBA, NHL or college basketball that day.
- **The Odds API** (free plan, 500 credits a month, needs a key, §17) fills those gaps: one credit per league, region and market type, so about one pull a day per league plus refreshes before the games the bot holds.
- **Polymarket** (public, no key) is a second opinion where the same game is listed there.
- The model: de-vig the moneyline (proportional method) for game winners; for spreads and totals, a normal distribution around the book's line with a per-sport spread (NFL 13.5 points, NBA 12, college football 15, NHL 2 goals…), at lower confidence. Games are matched by the teams in the market's `yes_sub_title` / `no_sub_title` and the start time (`occurrence_datetime`).
- **Pre-game only** by default (§16): during play, prices move faster than the bot's 15-second polls and ESPN's scores.

### 3.2 Weather: ensemble forecasts

Daily high and low temperatures in about 20 cities (Los Angeles, Denver, Las Vegas, San Francisco, Seattle, San Diego, New York, Chicago, Miami, Austin, Philadelphia…) and daily rain. They resolve on The Weather Company's reading for the city's station. Open-Meteo's ensemble API (free, no key) gives 82 forecasts per place (GFS's 31 members and ECMWF's 51), and NWS gives its point forecast. The model: the ensemble's daily maxima (or minima), recentred on a blend of the ensemble mean and NWS's forecast, widened by each station's recent forecast error (learned from the bot's own history), then the probability of each temperature bracket. Forecast skill grows sharply in the last 24 hours, when these markets trade most.

### 3.3 Crypto and index levels: a volatility model

"Bitcoin above $X at 5 pm ET" (`KXBTCD`), Ethereum (`KXETHD`), Bitcoin's 15-minute and range markets, the S&P 500 and Nasdaq-100 daily ranges (`KXINXU`, `KXNASDAQ100U`), gold and natural gas daily. Each is a digital option: with the spot price and its volatility, the fair probability is the lognormal probability of finishing beyond the strike (barrier markets aside). Spot comes from Kraken's public ticker (BTC, ETH) and Yahoo's quotes (indices, during the US session); volatility from the last day of 5-minute returns, with a floor. These settle on CF Benchmarks' Bitcoin index and the official index closes, which track those spots closely.

This is the "use what we already have" piece: the crypto bot's whole edifice reads Kraken's public data, and the stock bot's reads index prices. The prediction bot reads the same public sources itself (the bots share code, never a runtime link, §5.3).

### 3.4 The favorite–longshot bias (Kalshi's own history)

Research on Kalshi's data (Bürgi, Deng and Whelan, 2025) found that cheap contracts lose most of their price on average while expensive ones earn a little: buyers overpay for longshots. Kalshi's settled markets are public, so the bot measures this itself, per category and time to close, and refreshes it nightly.

The first measurement, from settled markets of the last 40 days (37 series, up to 140 markets each; the price is the bid/ask midpoint of the hourly candle that many hours before the close; the profit is per contract held to settlement, after $0.02 of fees):

4,218 markets from 34 series (sports, weather, crypto, index levels, gas prices, the Fed, Rotten Tomatoes, politics weeklies; three series had nothing settled). Yes rate = the share that resolved Yes; *buy Yes* pays the ask, *buy No* pays 1 − the bid, both plus the fee:

| Price | T−24 h: markets | Yes rate | Buy Yes | Buy No | T−1 h: markets | Yes rate | Buy Yes | Buy No |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 0–10¢ | 1,002 | 1.6% | −3.3¢ | −1.9¢ | 1,649 | 1.2% | −2.7¢ | −2.4¢ |
| 10–20¢ | 258 | 17.4% | −0.2¢ | −5.5¢ | 214 | 20.1% | +2.8¢ | −8.1¢ |
| 20–30¢ | 332 | 24.1% | −3.7¢ | −1.8¢ | 199 | 24.1% | −3.7¢ | −1.6¢ |
| 30–40¢ | 264 | 36.0% | −1.5¢ | −4.0¢ | 162 | 32.7% | −4.3¢ | −1.0¢ |
| 40–50¢ | 268 | 44.4% | −3.2¢ | −2.3¢ | 162 | 42.6% | −4.9¢ | −0.4¢ |
| 50–60¢ | 261 | 53.3% | −4.5¢ | −1.0¢ | 156 | 60.9% | +3.7¢ | −9.0¢ |
| 60–70¢ | 207 | 63.3% | −4.0¢ | −1.5¢ | 138 | 68.1% | +0.3¢ | −5.6¢ |
| 70–80¢ | 116 | 76.7% | −0.4¢ | −5.0¢ | 129 | 72.1% | −5.0¢ | −0.3¢ |
| 80–90¢ | 76 | 84.2% | −3.2¢ | −2.3¢ | 130 | 82.3% | −5.5¢ | +0.2¢ |
| 90–100¢ | 183 | 100% | −0.3¢ | −5.0¢ | 592 | 98.1% | −2.5¢ | −2.7¢ |

(T−48 h and T−6 h look the same.) **Kalshi's prices are well calibrated here, and once the spread and the fee are paid, buying either side loses 1–5¢ a contract in almost every bucket.** The few positive cells (+2.8¢, +3.7¢) rest on 150–250 markets, within noise. So, unlike the 2025 paper's longer sample, there is no longshot discount to harvest after Alpaca's fees, and **the calibration is not a trading model**. It stays as a nightly-refreshed prior for the agent and as a sanity check on the other models (a fair value far from what this table says for its bucket lowers the model's confidence). It also sets the bar: crossing the spread and paying the fee costs about 3–4¢ a contract, so `core.min_edge` stays at 4¢ and every edge has to come from information the price hasn't absorbed: the books, the forecasts, the spot price and its volatility, and the news.

### 3.5 News: the agent

Injuries and lineups before games, polls and rulings, Fed and data releases, Rotten Tomatoes and box office, launches: the agent's job, as in the other bots. It reads the news engine (§5), looks markets up, compares the price with the models and the books, and decides with a stated probability. Code sizes every trade from that probability.

### 3.6 What the bot does not do

- **Market making.** The paper simulator ignores queue position and depth, so a resting-quote strategy's paper results would be fiction.
- **Combos (parlays)**, scalar markets and markets with fewer than 15 minutes to close.
- **"Mentions" markets** (will someone say a word) by the core: no model can price them. The agent may, rarely, with research.

## 4. The bot's design

### 4.1 Components

```
Browser ─https─▶ Caddy ─▶ prediction-web (127.0.0.1:3103) ─▶ MongoDB ◀── prediction-engine (127.0.0.1:8791)
   └──── wss://engine.predictionmarketbot.app/v1/stream ──────────────────────────┘   │
        Alpaca paper (REST: account, orders, positions, activities, quotes; trade_updates if it carries them)
        Kalshi public REST (universe, quotes, books, candles, settled results)
        ESPN, The Odds API, Polymarket, Open-Meteo, NWS, Kraken, Yahoo (model inputs)
        The news engine's sources; the stack's llm, search, scraper and history store
```

The engine owns trading, as in the other bots: the only process with the Alpaca keys and the only writer of orders, positions and fills, with a MongoDB lease for one instance. The dashboard never trades; it reads MongoDB and sends the owner's signed commands to the engine (prefixes `pmb-stream.`, `pmb-request.`, IP salt `pmb-ip.`).

### 4.2 The engine's loops

| Every | Job |
| --- | --- |
| 10 s | heartbeat (the signed `/v1/status` the dashboard reads) |
| 15 s | the account and positions from Alpaca (`event_contract` only) into `cache`; marks |
| 15 s | quotes of the **watch set** from Kalshi in batches of tickers: held markets, open orders, the agent's watches, markets with a live model edge, the 300 busiest of the universe (≤ 600, ~6 requests). Moves on holdings wake the agent; exits are checked |
| 60 s | maintenance: order sync, stale orders cancelled, settlements (§4.7), the day's loss limit, the day's record after midnight New York time |
| 60 s | the edge core's pass (§4.4), never while an agent episode runs |
| 10 min | the **universe** (§4.3) from Kalshi's open markets; Alpaca's series list daily |
| per source | model inputs: ESPN scoreboards every 5 min (1 min within an hour of a game the bot holds), The Odds API per league once a day plus before held games, Open-Meteo and NWS hourly per station, Kraken every 15 s, Yahoo every 60 s in session |
| 1 min bars | history: each watched market's midpoint as a 1-minute bar (`@mb/history`), backfilled from Kalshi's candles |
| nightly | the calibration table (§3.4) and the forecast ledger's scores (§4.8) |
| continuous | the news engine (§5) |
| 1 s | the agent (§4.5) |

### 4.3 The universe

Kalshi's open markets (61 pages of 1,000, every 10 minutes), without combos, filtered to what the bot may trade: a category it trades (§16), an Alpaca-listed series, 15 minutes to 60 days from the close, a two-sided quote with a spread of at most 6¢, a Yes price from 4¢ to 96¢, and at least 200 contracts traded in 24 hours or 1,000 open. Each market's entities (teams, people, places, assets) are parsed from its title, sub-titles and rules, for the news engine. Kept in a `markets` collection (one document per market, dropped a week after it settles), which the dashboard's Markets page reads.

### 4.4 The edge core (rules)

Once a minute, for every universe market a model covers (§3.1–3.3; the calibration of §3.4 only checks them):

1. **Fair value** `p` and the model's confidence; nothing below `core.min_confidence`.
2. **Edge after costs**: buying Yes costs the ask plus $0.02; its edge is `p − ask − 0.02`. Buying No costs `1 − bid` plus $0.02; its edge is `(1 − p) − (1 − bid) − 0.02`.
3. **Entry** when the edge is at least `core.min_edge` (4¢), no position or open order on that market, the event's and category's caps allow it, the model's track record allows it (§4.8), and Alpaca's own quote agrees with Kalshi's within 2¢.
4. **Size** by fractional Kelly: stake fraction `kelly × (p − price) / (1 − price)` of equity, with `kelly` at 0.5, capped by the position, event and category limits, the cash left, and half the size Kalshi shows at that price.
5. **Order**: a limit at the ask (or bid) with `ioc`, so it fills now at that price or not at all.
6. **Exit**: hold to settlement by default. Sell at the bid when the price passes the model's fair value by `core.exit_edge` (take the gain early), or when the model turns against the position by the entry edge.

Every decision is a `decisions` document (`trigger_kind: "core"`, the model and its inputs) and a `forecasts` entry.

### 4.5 The agent

Same runtime as the other bots (`@mb/agent`): observations wake it, an episode looks things up step by step and answers with decisions, code checks and sizes them.

**What wakes it:**

| Source | Priority |
| --- | --- |
| News naming an entity of a market it holds (injury, lineup, ruling, poll, release) | P0 at review severity, else P1 |
| A held market moving 8 points against the position since its last review (5 s checks on the watch set) | P0; 8 points for it: P2 |
| A large model edge the core won't take alone (low confidence, or an edge over 15¢, which usually means the model missed something) | P1 |
| A held game starting, or a held market 2 hours from its close | P2 |
| A digest of busy markets no model covers, in the categories it trades, every 3 hours | P3 |
| Its own watches (price, move, news, time); a quiet-time review after 2 hours | as set; P2 |
| The owner's question or *Wake the agent* | P2 / P1 |

**Its tools:** `book` (positions, cash, exposure by category and event, open orders), `find_markets` (by words, category, series, closing window), `market` (rules, prices, Kalshi's order book, Alpaca's quote, the other markets of the event, the model's fair value and inputs, the calibration prior, a Polymarket match), `price_history`, `odds` (sportsbook lines and Polymarket), `scoreboard` (ESPN: status, score, injuries), `weather` (the station's forecasts and ensemble quantiles), `past_decisions` (with their scores), and the shared `news`, `dossier`, `item`, `calendar`, `history`, `past_news` and `research`.

**Its answer:** `buy` (ticker, outcome, its probability, the most it pays, conviction, horizon, thesis, evidence, optional take-profit and stop prices, optional resting order with an expiry), `sell`, `adjust_exits`, `hold`, plus the shared watches, notes and reply. Code checks the edge (`agent.min_edge`, 5¢ after fees, against its own probability), sizes it like the core's with the Kelly fraction scaled by conviction (0.75× to 1.25×), and runs the same risk checks. The prompt (`prediction-agent-v1`) asks for calibrated probabilities, base rates first, the market's price as the starting point, and action only on evidence the price hasn't absorbed.

### 4.6 Risk (defaults; all in Admin)

| Setting | Default | Note |
| --- | --- | --- |
| `risk.kelly_fraction` | 0.5 | half Kelly: risky; quarter Kelly is the usual cautious choice |
| `risk.max_position_pct` | 10% | cost of one market's position, of equity |
| `risk.max_event_pct` | 20% | all markets of one event (e.g. one game's winner, spread and total) |
| `risk.max_category_pct` | 60% | |
| `risk.max_open_positions` | 60 | |
| `risk.cash_reserve_pct` | 5% | |
| `risk.max_daily_loss_pct` | 20% | no new entries for the rest of the New York day |
| `risk.max_book_take_pct` | 50% | of Kalshi's displayed size at the order's price |
| `risk.min_price` / `max_price` | 0.04 / 0.96 | |
| `risk.max_spread` | 0.06 | |
| `risk.min_minutes_to_close` / `max_days_to_close` | 15 / 60 | entries only |
| `core.min_edge` / `agent.min_edge` | 0.04 / 0.05 | after fees |
| `sports.in_play_entries` | off | §16 |
| fees | $0.02 per contract per side | always counted in edges and P&L, whatever paper charges |

The worst a position can do is lose what it cost: no margin, no shorting, no stops needed for safety. The agent's breakers come from `@mb/agent` unchanged: a 20% drawdown from the peak pauses new entries until the owner resumes them; a slow model or a run of invalid answers pauses the agent's entries while it lasts.

### 4.7 Settlement and reconciliation

Each minute, held markets whose Kalshi status is settled get their result. The bot books the payout ($1 a contract on the right side), writes a `settlements` document with the P&L, emits `position.settled`, posts *Won* or *Lost* to Discord and writes the result into the forecast ledger. A position that disappears from Alpaca after its market settled is expected, not a mismatch; the cash is reconciled with Alpaca's non-trade activity when it arrives (up to 24 hours). A position Alpaca holds and the books don't know is reported, never touched.

### 4.8 The forecast ledger

Every probability the bot acts on (each model run that leads to a decision, and every agent decision) is stored with the market's price at that moment. At resolution each gets its Brier score next to the market's. Analytics shows, per model, category and month: the bot's score against the market's, the calibration curve, and the return per price bucket. **A model whose last 200 resolved forecasts score worse than the market stops opening positions** until it scores better again (`core.min_skill`); the agent is shown its own record in its brief.

### 4.9 Alerts (Discord, its own channel)

Fills (*Bought 120 No on "Chiefs win vs Rams" at 46¢, model 58%*), settlements (*Won $54.00*), the day's summary, the agent's breakers, engine errors, the dashboard's errors and deploy failures, the same as the other bots.

## 5. News and data sources

### 5.1 The news engine

`@mb/wire` unchanged. The bot's **symbols are entities**: `team:nfl:KC`, `person:donald-trump`, `city:LAX`, `asset:BTC`. Each has its aliases (names, nicknames, abbreviations). The lexicon's matcher spots them in a text; the engine maps an entity to its markets. Held entities are those of held markets, the universe's are the rest. An item that names none of them, and isn't market-wide, is dropped as irrelevant, as in the other bots.

Categories (`prediction-core/src/wire.ts`, with severity bases): `injury`, `lineup`, `suspension`, `trade_signing`, `coaching_change`, `game_result`, `line_move`, `poll`, `election_result`, `legal_ruling`, `policy_statement`, `macro_release`, `weather_alert`, `forecast_change`, `entertainment`, `award`, `launch`, `odds_swing`, `sentiment_spike`, `venue_outage`, `venue_status`, `general`.

### 5.2 Sources (all keyless unless noted)

| Area | Sources |
| --- | --- |
| Sports | ESPN's league news JSON (NFL, college football, NBA, men's and women's college basketball, NHL, MLB, MLS, Premier League, La Liga, Champions League, Liga MX, UFC, PGA, ATP/WTA, F1, NASCAR), ESPN injuries per team for held games, ESPN scoreboards (game state: an item when a held game starts and ends), RotoWire player news RSS (NFL, NBA, NHL, MLB, soccer), CBS Sports and Yahoo Sports RSS, HLTV RSS (CS2), sportsbook line moves (`line_move`, from ESPN and The Odds API through `MetricWatcher`) |
| Politics | from the shared catalog: White House, DOJ, OFAC, the Fed, Truth Social (the trumpstruth.org mirror); Politico, The Hill, NPR Politics, Axios RSS; Bluesky accounts (as stock's: politico, axios, semafor, apnews, plus election desks); Supreme Court opinions; Polymarket and Kalshi odds swings |
| Economics | the shared ForexFactory calendar, BLS and FRED release actuals, the central banks, the macro calendar (FOMC, CPI, jobs, PPI, GDP, PCE to 2027); AAA's national gas average (scraped daily, for `KXAAAGAS*`) |
| Weather | NWS alerts and point forecasts for the settlement stations (`forecast_change` when a day's forecast high moves 2°F), Open-Meteo ensembles, NHC hurricane RSS |
| Entertainment | Variety, The Hollywood Reporter, Deadline, Billboard RSS; Rotten Tomatoes scores of the films in open markets (headless, through the scraper); Netflix's weekly Top 10; Wikipedia page-view spikes (shared `attention`) |
| Science, tech | The Verge, TechCrunch, Ars Technica RSS; Launch Library 2 (launch schedules) |
| Crypto, indices | Kraken's public ticker, Yahoo quotes (model inputs, not news) |

About 60 sources at launch. Each is isolated: a broken one only degrades itself, as in the other bots. The SEC feeds are left out (the shared SEC rate limit is split between two bots, and the prediction bot has no use for filings).

### 5.3 Reusing what the other bots have

- **Code, yes**: the shared catalog (government feeds, Truth Social, ForexFactory, central banks, macro actuals), the shared Kalshi/Polymarket odds source, the Bluesky and attention helpers, the macro calendar, the research tool, the article summaries, the dossier, the history store. The prediction bot gets all of it by depending on `@mb/wire`, `@mb/agent` and `@mb/history`, with no change to them.
- **Source lists, yes**: stock's Politico feed and Bluesky accounts are a few URLs and handles, copied into the prediction catalog (no code moves, so the live bots' images don't change).
- **Data at runtime, no**: the architecture keeps the bots independent (no runtime link, separate databases and users), so the prediction bot doesn't read the other bots' MongoDB or history databases; it fetches the same public feeds itself. §16 offers a read-only grant on the other bots' news archives for the agent's `past_news` as a later option.

## 6. Data model

**MongoDB `predictionmarketbot`** (users `prediction_engine`, `prediction_web`; role `prediction_dashboard`): the shared base collections (settings, engine state, lease, events, commands, audit, notifications, wire items and triggers, AI calls, search usage, the agent's episodes, watches and notes, sign-in, web bans) plus:

| Collection | Contents |
| --- | --- |
| `markets` | the universe: one document per market (prices, volume, open interest, close, category, tags, entities, the model's fair value and edge), TTL a week after settlement |
| `decisions` | each requested action, its checks, the model or agent episode, what happened |
| `orders` | every Alpaca order (`pmb-` client ids), synced |
| `position_plans` | per market and outcome: entry, fair value, exits, thesis, book (`core` or `agent`) |
| `settlements` | each resolved position: result, payout, P&L, fees |
| `forecasts` | every probability acted on, the market's price then, the result and both Brier scores |
| `daily_stats` | the New York day's equity, P&L, wins and losses, by category |
| `cache` | the account snapshot, equity history, the calibration table, model inputs |

**History store `prediction_history`** (role of the same name): 1-minute bars of watched markets' midpoints, the news archive, the news moves. The same `@mb/history` migrations as the other bots.

## 7. The dashboard (`apps/prediction-web`)

A copy of stock-web's structure (thin binders around `@mb/ui` and `@mb/web-kit`), the same sections and URLs:

| Page | What changes from stock |
| --- | --- |
| Live | equity against the $10,000 start, cash, open positions and their maximum payout, the model feed, the engine card (Alpaca and Kalshi rows), the activity feed |
| Agent | unchanged (`@mb/ui/agent`) |
| Holdings | positions grouped by category and event: outcome, contracts, cost, mark (the bid), unrealized P&L, payout if right, close time, fair value, thesis; the owner's *Sell* button |
| Trades | fills and settlements |
| Markets | the universe by category (tabs), searchable: price, 24 h volume, close, fair value and edge where a model covers it, watched by the agent; `/markets/[ticker]`: price chart (history bars, Kalshi's candles before), order book, rules, the bot's forecasts, decisions and trades |
| News | unchanged (`@mb/ui/wire`) |
| Analytics | equity curve, P&L by category and by decider (core models, agent), **the forecast ledger**: Brier against the market, calibration curve, return per price bucket |
| Journal | the New York day |
| About | how this bot works, and links to its two sister projects |
| Admin | the settings sections of §4.6 plus the models' and sources', system health (with an Alpaca and a Kalshi card), Server |

Branding: a mark of its own (as built: a dome-headed robot with a visor, black and white like the other two, at the owner's request), a generated OG image like crypto's; the landing page's topology tints it with the palette's third color (`--series-3`, green) as it tints the other two. The other two dashboards' About pages link to it.

## 8. The landing page

- The h1 and texts say three bots; a third card (PredictionMarketBot, predictionmarketbot.app); `lib/site.ts`, the OG image and the keywords.
- **The "How they work" animation** (`lib/topology.ts`, `components/topology.tsx`): today its layout is built by mirroring the stock engine to make crypto's, so a third engine needs its own placement. Plan: the prediction engine sits centered below the shared column (wide layout) or as a third card in the row (tall layout), with hand-routed edges to the seven shared nodes and the browser; the dashboards node lists three domains (two rows in the wide layout); the paper-accounts node gets a third segment (shorter labels: *Alpaca stocks*, *Kraken*, *Alpaca Kalshi*); a third color token `--bot-prediction`; the timeline goes from a 16-second loop with two episodes to 24 seconds with three; the eight `bot === "crypto" ? … : …` branches become a per-bot table. The embed (`/embed/topology`) follows by itself.
- Deployed by Vercel when `main` is pushed (§16).

## 9. Platform changes for a third bot

| File | Change |
| --- | --- |
| `packages/config/eslint.mjs` | `APPS` and `boundaries()` for any number of bots: a bot's code may import no other bot's packages |
| `packages/config/env.mjs`, `mb-env.mjs`, its test | `BOTS` gains `prediction` (also keeps `PREDICTION_*` away from the other bots' dev processes) |
| root `package.json` | `dev:prediction-engine`, `dev:prediction-web` |
| `compose.yml` | `prediction-engine` (8791, networks default, ai, db, 1 GB) and `prediction-web` (3103, web and db, 512 MB); `mongo` gets the two passwords and `PREDICTION_DB`; `history` its password and `prediction_history` in `HISTORY_DATABASES`; `history-backup`'s loop; `llm --parallel 4` |
| `compose.smoke.yml` | both new services (18791, 13103), the staging database, every engine's allowed origins |
| `docker/mongo/init.js` | the database, role and two users (idempotent, re-run on the live server) |
| `packages/history/docker/initdb.sh` | nothing (it reads `HISTORY_DATABASES`); on the live volume the same SQL runs by hand once (§14) |
| `docker/web/autodeploy.mjs` | `prediction-web` in `APPS`, with its webhook |
| `docker/web/Dockerfile` | comment only (`APP=prediction-web`, `CORE=prediction-core`) |
| `apps/{crypto,stock}-engine/Dockerfile` | copy the new apps' `package.json` (they keep the lockfile whole) |
| `.dockerignore` | `apps/prediction-web/tests` |
| `apps/scraper/server.mjs` | queue 16 → 24 places, 8 per caller kept, so three bots can't starve each other (**the one behavior change for the live bots**: their headless sources pause a few seconds when the scraper is redeployed) |
| `.env.example` | the PREDICTION section, the new HISTORY and MONGO passwords, the header |

Left alone on purpose: `@mb/wire`'s metered-search split (`SHARING_ENGINES = 2`; no engine passes the metered keys to research today, and the prediction bot won't either) and the SEC rate limit (the prediction catalog has no SEC feeds).

**The model server's fourth slot:** `--parallel 3` → `4` with the same unified 96k-token cache, so no extra GPU memory for the cache. llama.cpp hands requests to any idle slot (nothing routes per bot), so the change only lets a fourth request run instead of queueing. More parallel streams mean fewer tokens a second each, which can trip the agents' slow-model breaker (35 tokens/s over five steps) at the busiest moments. Prediction's busy times (evenings, weekends) are mostly when the stock market is closed. Restarting `llm` pauses both live bots' AI for about a minute, so it happens between their episodes.

**The live bots' engines are not redeployed.** Their bundles don't change; the build proves it by building both before and after and comparing `dist/main.js`. Their dashboards rebuild by themselves on the commits that change `@mb/ui`, the lockfile or their About pages (a few seconds of 502 each, as on every such commit).

## 10. Server: Caddy, DNS, certificates

- **DNS** (owner, done): `predictionmarketbot.app`, `www` and `engine` resolve to the server's address; nameservers Vercel's; CAA allows Let's Encrypt.
- **Caddy** (staged tonight, `Caddyfile.new` in the session's scratchpad, parsed OK by `caddy adapt`): `predictionmarketbot.app` → 127.0.0.1:3103 with the `(webapp)` snippet, `www.predictionmarketbot.app` → redirect, `engine.predictionmarketbot.app` → `import engine 127.0.0.1:8791` (only the stream and the health checks). `/etc/caddy/Caddyfile` is root's, so the owner installs it with sudo; certificates arrive within seconds; both sites answer 502 until the containers run.
- **`.env`** (done tonight, nothing printed, backup `.env.bak-20261202-231636`): the PREDICTION section, with the stream and auth secrets, the two MongoDB passwords, the history password and the sender (`PredictionMarketBot <…@colinfran.com>`, the domain the other bots send from) generated or derived; the Alpaca keys, the Odds API key and the Discord webhook left for the owner.
- **SERVER.md still describes the Windows server** (`C:\Caddy`, Docker Desktop, scheduled tasks). The server is Linux since 1ceb965 (Caddy under systemd at `/etc/caddy`, Docker Engine, the deploys through `systemd-run`); the sections this build touches get the Linux facts, and the rest is listed as a follow-up (§18).

## 11. Docs

- **New `docs/PREDICTION.md`**: the bot's design, in the shape of STOCK.md (scope decisions, components, loops, the core and its models, the agent, the news engine, risk, settlement, the forecast ledger, the data model, testing, known limitations).
- **`docs/ARCHITECTURE.md`**: three bots in every table (the bots table, topology, layout, what is shared, dependency direction, what stays per bot).
- **`docs/SERVER.md`**: the new services, ports, variables (§3.2, §3.4, §3.6, §3.8), Caddy's sites, the history database by hand, the fourth model slot, the deploys.
- **`README.md`**, **`AGENTS.md`** (three bots in the rules, the boundaries and the env sections), `contracts/README.md` (a prediction row; also drop the stale `prompts` lines).

## 12. Contracts and tests

- `contracts/prediction/` created on the first run (`UPDATE_CONTRACTS=1`, allowed for a new bot): settings and command schemas, default settings, events, indexes, the wire catalog, the agent's system prompt and schemas, parsed fixtures.
- **The crypto and stock snapshots must not change.** A diff stops the build until it is explained.
- Tests, in the stock bot's style (in-memory MongoDB, a fake broker): the Alpaca client against the documented and probed shapes; a fake Alpaca paper account for event contracts (limit-only, outcome rules, fills at the touch, settlement); Kalshi parsers against real payloads captured tonight; every model (de-vig, spread and total, the weather bracket, the lognormal, the calibration); the core's edge, sizing and caps; the risk checks; settlement and reconciliation; the forecast ledger and the skill gate; the agent's tools, observations and answer; the lexicon's entity matching; the dashboard's formatting and settings sections. The repo's test count only grows.
- The gate on every commit: `pnpm typecheck && pnpm test && pnpm lint && pnpm build`, no warnings. A boot test of the new images with `compose.smoke.yml` before the first deploy.

## 13. How the ground rules hold

1. **Paper only**: the client hard-codes `paper-api.alpaca.markets`, like stock's.
2. **One engine per broker state**: the bot has its own paper account; smoke tests use fake keys and a staging database.
3. **Settings** change only through `settings.update`; the build changes no live bot's settings.
4. **Env**: `.env` stays uncommitted; `.env.example` gets names only; nothing printed.
5. **LF** everywhere.
6. **Volumes**: the wallet, history and MongoDB volumes are untouched; the new databases are created inside them by `init.js` and `psql`, never by recreating a volume.
7. **One bot's change never redeploys another's engine**; `mongo` and `llm` are recreated once, at a quiet time between episodes.
8. **Fans**: untouched.

## 14. Rollout

Each step is one commit (or a few), gated, in this order, so that whatever is finished by morning works.

| # | Step | Deploys |
| --- | --- | --- |
| 0 | **Probe** with the new keys, read-only: account, positions, `/v1/event_contracts/*` (envelope, pagination), assets, activities. *Done 2026-12-02 (§1); its answers become the client's test fixtures.* | none |
| 1 | Platform for a third bot (§9's config, scraper queue) | scraper (seconds) |
| 2 | `@mb/prediction-core`: settings, commands, events, db, agent answer, wire categories, the models (pure functions), stream tokens | none |
| 3 | `apps/prediction-engine`: skeleton (boots, lease, stream, status), Alpaca client, Kalshi client, universe, watch-set quotes, history bars | none yet |
| 4 | Execution, risk, settlement, the forecast ledger, maintenance; the fake broker and their tests | none yet |
| 5 | The models' inputs (ESPN, The Odds API, Open-Meteo, NWS, Kraken, Yahoo), the edge core | none yet |
| 6 | The news engine: catalog, lexicon, policy, sources, fixtures | none yet |
| 7 | The agent: prompt, tools, observations, answer | none yet |
| 8 | `apps/prediction-web` | none yet |
| 9 | compose, smoke file, `init.js`, autodeploy, Dockerfiles; boot test with `compose.smoke.yml` | none |
| 10 | **Go live**, at a quiet moment (no episode running on either bot): recreate `mongo` with the new variables and run `init.js` (both bots' database pauses a few seconds); create `prediction_history` with `psql`; `llm` with four slots (AI pauses ~1 min); `docker compose up -d --build prediction-engine`; the commit deploys `prediction-web`; check https://predictionmarketbot.app, the stream, the first universe, the first quotes | mongo, llm, the new services |
| 11 | Landing page; README, ARCHITECTURE, SERVER, AGENTS, PREDICTION.md | landing on push |
| 12 | A short morning note (`docs/plans/PREDICTION.md` *As built*) with what was verified and what waits for the keys or the webhook | |

Without the Alpaca keys the engine boots and runs everything except trading: universe, quotes, models, news, history and the dashboard. The broker card says *no keys*, and the agent and the core open nothing. Adding the keys and running `docker compose up -d prediction-engine` starts trading.

Priority if the night runs short: steps 0–4, 7, 8, 9, 10 first (a working bot that trades through the agent), then 5 (the models and the core), then 6's long tail of sources and 11's animation.

## 15. Risks and known limitations

- **The Alpaca API is one day old.** The data endpoints have no reference documentation; shapes may differ from the guide. Mitigation: the probe, tolerant parsers, every rejection logged with Alpaca's message, and the breaker for invalid answers.
- **Not every Kalshi market is on Alpaca** (274 of 17,348 series aren't; one open market of 61,000 on 12-02). The universe keeps only series Alpaca lists, and an order's symbol is checked through Alpaca's contracts endpoint first.
- **One rate limit for everything Alpaca**: 200 requests a minute per account. The bot polls prices from Kalshi's public API and keeps Alpaca for the account, orders and the quote before each order (about 20 requests a minute at rest).
- **Paper fills are generous** (no depth, no queue): the book-take cap keeps sizes honest, but slippage on fast markets is still understated.
- **Settlement lag**: payouts up to 24 hours late; the books use Kalshi's result at once and reconcile cash later, so the dashboard's cash can lead Alpaca's for a day.
- **Model risk**: a wrong mapping (the wrong game, the wrong station) prices the wrong question. Mitigations: strict matching (teams and start time; station by name), low confidence when anything is ambiguous, the agent's review of edges over 15¢, and the skill gate.
- **The shared model server gets a fourth stream**: slower steps at peak times, possible slow-model breaker trips (they pause only entries, and lift by themselves).
- **Free sources can change or vanish** (ESPN's API is unofficial; The Odds API's free plan is small).
- **Risky settings lose money fast when the models are wrong.** Half Kelly on a miscalibrated model is the classic way to halve an account. The skill gate and the 20% drawdown breaker are the brakes.
- **Kalshi's public API rate limits** are not clearly published; the client paces itself to 5 requests a second and backs off on 429.

## 16. Decisions for you (the build uses the default unless you say otherwise)

1. **Name and places**: PredictionMarketBot; `apps/prediction-engine`, `apps/prediction-web`, `@mb/prediction-core`; database `predictionmarketbot`; ports 8791 and 3103; env prefix `PREDICTION_`. *Default: as written.*
2. **Risk level**: §4.6 (half Kelly, 10% per market, 20% per event, 4¢ minimum edge, 20% daily loss stop). *Default: as written; everything is in Admin.*
3. **Categories**: sports, politics, elections, economics, weather, entertainment, crypto, financials, commodities, science and technology; Mentions for the agent only; combos never. *Default: as written.*
4. **In-play sports**: no new entries once a game has started; exits allowed. *Default: off, a switch in Admin.*
5. **The agent starts on** (trading) as soon as the keys exist, like the other bots. *Default: on.*
6. **Reading the other bots' news archives** (a read-only Postgres grant for `past_news`): *Default: no, the bots stay independent.*
7. **The model server's fourth slot** (and the restart of `llm`, ~1 minute without AI for both bots, between episodes). *Default: yes.*
8. **`mongo` recreated tonight** for the new users (a few seconds' pause for both bots, between episodes). *Default: yes, at the quietest moment of the night.*
9. **Pushing `main` to GitHub** at the end, so Vercel deploys the landing page (AGENTS.md says the owner pushes; you asked for it to be done by morning). *Default: I push.*
10. **The live bots' dashboards** redeploy themselves on the commits that touch `@mb/ui` or their About pages (seconds of 502). *Default: yes.*

## 17. What you provide

| When | What | Where |
| --- | --- | --- |
| Tonight | ~~Caddy: install the staged Caddyfile and reload~~ **done** | §10 |
| Tonight | ~~A new Alpaca paper account with $10,000, its API key and secret~~ **done** (verified by the probe) | `.env`: `PREDICTION_ALPACA_API_KEY`, `PREDICTION_ALPACA_SECRET_KEY` |
| Tonight | ~~The Odds API key (free plan)~~ **done** (verified) | `PREDICTION_ODDS_API_KEY` |
| Morning | A Discord webhook for the bot's new channel | `PREDICTION_DISCORD_WEBHOOK_URL` |
| Morning, optional | An analytics site id for the new dashboard (`@colinfran/analytics`, like the others'); until then the dashboard has none | tell me, or edit `layout.tsx` |
| Morning | After adding a key: `docker compose up -d prediction-engine` (or ask me) | |

Everything else (secrets, database users, the history database, the sender address, DNS checks, certificates, deploys) is generated or done by the build.

## 18. Later (not in v1)

- In-play models (live win probability from the score and clock).
- Kalshi's authenticated WebSocket (needs a Kalshi account) for real-time books instead of polling.
- More models: Fed decisions from futures, CPI from the Cleveland Fed's nowcast, gas from EIA's weekly data, box office from tracking.
- The read-only news-archive grant (decision 6).
- Bringing SERVER.md's Windows-era sections up to date with the Linux server.
- Polymarket as a second venue, if Alpaca or a paper venue offers it.

## Sources

- Alpaca, *Alpaca Launches Prediction Markets for Paper Trading on Trading API* (2026-12-02): https://alpaca.markets/blog/alpaca-launches-prediction-markets-for-paper-trading-on-trading-api/
- Alpaca docs, *Prediction Markets*: https://docs.alpaca.markets/us/docs/prediction-markets; *FAQs*: https://docs.alpaca.markets/us/docs/prediction-markets-faqs; changelog: https://docs.alpaca.markets/us/changelog/2026-12-02-event-contracts-559214b.md; *Create an Order*: https://docs.alpaca.markets/us/reference/postorder
- Alpaca on X (2026-12-02): https://x.com/AlpacaHQ/status/2128145966175801809; the Kalshi partnership (2026-08-31): https://www.businesswire.com/news/home/20260831508238/en/Alpaca-Partners-with-Kalshi-to-Expand-Prediction-Market-Access-Through-Its-Global-Brokerage-Infrastructure
- Alpaca's MCP server: https://github.com/alpacahq/alpaca-mcp-server (releases: https://github.com/alpacahq/alpaca-mcp-server/releases); docs: https://docs.alpaca.markets/docs/alpaca-mcp-server
- Alpaca paper accounts (new accounts with a chosen balance): https://docs.alpaca.markets/us/docs/paper-trading
- Kalshi's public API (probed 2026-12-02): https://api.elections.kalshi.com/trade-api/v2 (`/series`, `/events`, `/markets`, `/markets/{ticker}/orderbook`, `/series/{s}/markets/{t}/candlesticks`, `/markets/trades`); rate limits: https://docs.kalshi.com/getting_started/rate_limits
- Bürgi, Deng and Whelan, *Makers and Takers: The Economics of the Kalshi Prediction Market* (2025)
- ESPN's public site API (unofficial): `https://site.api.espn.com/apis/site/v2/sports/{sport}/{league}/scoreboard`
- The Odds API: https://the-odds-api.com
- Polymarket's Gamma API: https://gamma-api.polymarket.com
- Open-Meteo's ensemble API: https://open-meteo.com/en/docs/ensemble-api; NWS API: https://www.weather.gov/documentation/services-web-api
- Kraken's public REST API: https://docs.kraken.com/api/
