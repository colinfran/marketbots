# Server setup and operations

How the `marketbots` Docker stack runs on the Windows server: first-time setup, the env file, everyday commands, the paper wallet and database volumes, the swap from the old stacks, the web apps, the local LLM and troubleshooting. Commands are for **PowerShell** on the server, run from the repo root (`C:\Users\colin\Documents\GitHub\marketbots`) unless noted.

This replaces both old `docs/WINDOWS_SERVER_SETUP.md` guides (cryptomarketbot and stockmarketbot). How the pieces fit together: [ARCHITECTURE.md](ARCHITECTURE.md).

What runs where:

| Where | What | Config |
| --- | --- | --- |
| Windows server, Docker stack `marketbots` | `crypto-engine` on 127.0.0.1:8787 (with the Kraken CLI paper wallet), `stock-engine` on 127.0.0.1:8788, the dashboards `crypto-web` on 127.0.0.1:3101 and `stock-web` on 127.0.0.1:3102, `mongo` (both bots' MongoDB, no host port) and `mongo-backup`, `scraper` (no host port), `llm` (llama.cpp with the local model on both GPUs, no host port), `search` (SearXNG for local research, no host port), `history` (Postgres with TimescaleDB and pgvector, no host port), `history-backup` and `wallet-backup`. For local dev only: `mongo-dev` (profile `dev`, 127.0.0.1:27018) | `compose.yml`, `.env` at the repo root |
| Caddy on the Windows host | `cryptomarketbot.app` → 127.0.0.1:3101, `stockmarketbot.app` → 127.0.0.1:3102 (their `www.` names redirect); `engine.cryptomarketbot.app` → 127.0.0.1:8787, `engine.stockmarketbot.app` → 127.0.0.1:8788 (only the WebSocket stream and the health checks); their access log and ban list (§8.6) | `C:\Caddy\Caddyfile`, `C:\Caddy\marketbots-banned.caddy` |
| The Windows host, outside Docker | The host agent and its LibreHardwareMonitor (Admin → Server, the motherboard fans; §11); the `Web deploy` task, which the repo's git hooks start on every commit to `main` (§8) | `.env` at the repo root (its HOST section) |
| Vercel | one project: the landing page, `apps/landing` at marketbots.vercel.app (§8.5) | its project settings |
| Alpaca | the stock bot's paper account | `.env` (`STOCK_ALPACA_*`, engine only) |
| Docker stack `marketbots`, PredictionMarketBot (§12) | `prediction-engine` on 127.0.0.1:8791 and the dashboard `prediction-web` on 127.0.0.1:3103; its database `predictionmarketbot` on `mongo` and `prediction_history` on `history` | `compose.yml`, `.env` (PREDICTION section) |
| Caddy on the Linux host (§12.2) | `predictionmarketbot.app` → 127.0.0.1:3103 (its `www.` name redirects); `engine.predictionmarketbot.app` → 127.0.0.1:8791 (only the WebSocket stream and the health checks) | `/etc/caddy/Caddyfile` |
| Alpaca, The Odds API | the prediction bot's own paper account; the sports model's lines (free plan) | `.env` (`PREDICTION_ALPACA_*`, `PREDICTION_ODDS_API_KEY`, engine only) |

The two bots are independent: separate images, containers, ports, variables, databases, database users, leases and stream secrets. Deploying, restarting or crashing one never touches the other. At runtime they share only the scraper, the LLM, the history service and the MongoDB server (each bot with its own database and users on both), and the server's IP address.

Until 2026-11-07 the dashboards ran on Vercel and both bots' database was an Azure DocumentDB free-tier cluster (§1, §7). The two dashboard projects on Vercel and the cluster stay, unused, until the owner deletes them.

---

## 1. Accounts and secrets (once)

**MongoDB**: the stack's own `mongo` container (§6.6), MongoDB 8.0 as a single-member replica set, with no account anywhere. Its users and their passwords are in `.env`'s MONGO section (§3.8). Admin → System's *Database storage* card shows what MongoDB reports, against a 32 GB budget (§6.6).

**Azure DocumentDB** (retired on 2026-11-07, kept until the owner deletes it): the free-tier cluster both bots used from 2026-10-30. Its compute was burstable, and from 2026-10-31 its CPU allowance stayed used up: the capped cluster refused some queries with `TooManyLogicalSessions` (*An unexpected internal error has occurred.*, code 261), which the engines retried and the dashboards reported as *Server error* alerts. That is why the database moved onto the server ([plans/LOCAL-MONGO.md](plans/LOCAL-MONGO.md)). Nothing in the stack reads it any more; `.env` still holds its `MONGODB_URI` (local dev, §3.5) and the read-only metrics service principal (`AZURE_*`, `marketbots-metrics`), both deleted with the cluster.

**Alpaca (stock)**: the paper account, reset to **10,000**. Total return is measured from $10,000 and every P&L number comes from Alpaca, so the account belongs to this bot alone. A reset can issue new keys. Debit spreads need **options level 3** (Admin shows the level the engine sees). Alpaca's free market-data stream allows **one connection per account**: never run a second engine, script or notebook with these keys.

**Kraken (crypto)**: no account and no keys. Market data is public; orders go to the Kraken CLI paper wallet inside the container.

**AI**: no outside AI service and no AI key. Both engines use the local model server and its search service (§9).

**useSend** (`USESEND_API_KEY`, `USESEND_BASE_URL`, `USESEND_FROM_EMAIL`; no defaults): sends the owner's sign-in magic links, and the sign-in codes the dashboard asks for when it runs as an installed Home Screen app (that app keeps its own cookies, so a link opened in the browser wouldn't sign it in). Links and codes only ever go to `OWNER_EMAIL`; nobody else can sign in.

**Random secrets**: each bot has its own `STREAM_TOKEN_SECRET` and `BETTER_AUTH_SECRET`; never reuse one across bots. Generate each with:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**News API keys** (optional, free): listed in `.env.example`, the ones both bots use in SHARED, each bot's own in its section. A source whose key is empty stays off.

---

## 2. Server prerequisites (once)

The server is a shared Windows 11 Pro home PC (i5-11400, 32 GB RAM, an RTX 3070 8 GB and an RTX 2080 SUPER 8 GB) that also runs Jellyfin, a torrent stack, useSend and other containers. Every service in this stack has a memory cap (§5.5).

**Docker Desktop** with the WSL2 backend; the engines are Linux containers. In *Settings → General*, enable *Start Docker Desktop when you sign in*, and make sure the machine signs in after a reboot, or Docker won't start, and with it the engines, the dashboards and the database. The Docker VM has 15.5 GiB (half the host's RAM, no `.wslconfig`), which is enough. Docker's disk, and with it every named volume, is on C: (`%LOCALAPPDATA%\Docker\wsl\disk`).

```powershell
docker version          # "Server: ... OS/Arch: linux/amd64" (not windows/amd64)
docker compose version
git --version
node --version          # 22.12 or newer (local dev, the secret one-liner)
```

If it says `windows/amd64`, switch Docker Desktop to Linux containers (tray icon → *Switch to Linux containers*).

**GPU power limit:** under model work the RTX 2080 SUPER reached 91 °C at its default 250 W ([LOCAL-AI.md §5.1](plans/LOCAL-AI.md#51-step-0-results-2026-102728)), so it runs capped at 200 W (180 W until 2026-10-30). Generating text is limited by memory bandwidth, and a 180 W cap cost no measurable speed. The cap mostly trims spikes: uncapped, the card went past 200 W in 0.4% of samples, all at 62–77 °C. Its heat comes from sustained draw (85 °C or more 90% of the time at 120–140 W averaged over a minute), so its airflow matters more than the cap. The driver forgets the cap on restart, so a startup task sets it again. Once, from an administrator PowerShell (`-Force` replaces an existing task, so the same block changes the cap):

```powershell
$uuid = "GPU-c2f63837-86e4-7c90-764a-3de017193048"   # the 2080 SUPER (nvidia-smi -L)
nvidia-smi -i $uuid -pl 200
$trigger = New-ScheduledTaskTrigger -AtStartup; $trigger.Delay = "PT1M"
Register-ScheduledTask -TaskName "GPU power limit (2080 SUPER)" -TaskPath "\marketbots\" -Trigger $trigger -Force `
  -Action (New-ScheduledTaskAction -Execute "C:\Windows\System32\nvidia-smi.exe" -Argument "-i $uuid -pl 200") `
  -Principal (New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest)
nvidia-smi --query-gpu=name,power.limit,power.default_limit --format=csv   # 200.00 W on the 2080 SUPER
```

**Caddy** runs on the Windows host, not in Docker: `C:\Caddy\caddy.exe run --config C:\Caddy\Caddyfile`, started at sign-in by the scheduled task *Caddy Reverse Proxy* (`C:\Caddy\StartCaddy.vbs`). `C:\Caddy\CaddyTray.ps1` is its tray controller; its *Restart* stops the process and starts the task again, which blinks every site for a second. Caddy terminates TLS, gets and renews the certificates, and passes WebSocket upgrades through on its own. It also serves the server's other stacks (useSend, cron, the Jellyfin passthrough); only the sites below are this stack's.

Its admin API listens on 127.0.0.2, not on the default 127.0.0.1 (global options at the top of the Caddyfile, beside the Jellyfin passthrough's `servers` block):

```caddy
{
	admin 127.0.0.2:2019 {
		origins 127.0.0.2:2019
	}
	servers :443 { … }
}
```

(`origins` lets a request addressed to 127.0.0.2 through Caddy's `Host` check, which only accepts `localhost` and 127.0.0.1 by default. That check is no protection, since a client chooses its `Host` header; the address is.)

Docker Desktop forwards `host.docker.internal` to the host's 127.0.0.1, so every container on this machine reaches whatever listens there. On 2026-11-05 a throwaway container read Caddy's configuration through the default admin address with a forged `Host` header: it could have rewritten it, for example to serve `C:\` on a public site. The containers don't reach 127.0.0.2 (probed on 2026-11-07), and the host still can, so a reload needs no restart. The other loopback services the containers reach all require a secret: the engines' signed API, the host agent, LibreHardwareMonitor, the cron stack's Postgres.

Every marketbots site imports one snippet: the access log and the ban list (§8.6).

```caddy
(marketbots) {
	log {
		output file C:/Caddy/logs/marketbots.log {
			roll_size 20MiB
			roll_keep 20
			roll_keep_for 720h
		}
		format filter {
			request>uri query {
				replace token REDACTED
			}
		}
	}
	import C:/Caddy/marketbots-banned.caddy
	abort @banned
}
```

The dashboards' sites:

```caddy
(webapp) {
	import marketbots
	# The dashboards use no WebSockets (the stream goes to engine.<domain>) and no image optimizer:
	# both are where 2026's self-hosted-only Next.js advisories were.
	@upgrade header Upgrade *
	respond @upgrade 400
	respond /_next/image* 404
}

cryptomarketbot.app {
	import webapp
	reverse_proxy 127.0.0.1:3101
}

www.cryptomarketbot.app {
	redir https://cryptomarketbot.app{uri} permanent
}

stockmarketbot.app {
	import webapp
	reverse_proxy 127.0.0.1:3102
}

www.stockmarketbot.app {
	redir https://stockmarketbot.app{uri} permanent
}
```

Caddy sets `X-Forwarded-For` to the visitor's address (one sent by the visitor is replaced) and `X-Forwarded-Host`: the login rate limit keys on a hash of the first, the dashboards' same-origin check reads the second. Next compresses its own responses, so the sites have no `encode`, which could hold back streamed pages.

The engine sites pass on only what browsers use: the live stream and the health checks. They use no `handle` blocks: Caddy orders `handle` before `abort`, which would let a banned visitor through.

```caddy
(engine) {
	import marketbots
	@private not path /v1/stream /healthz /readyz
	respond @private 404
	reverse_proxy {args[0]}
}

engine.cryptomarketbot.app {
	import engine 127.0.0.1:8787
}

engine.stockmarketbot.app {
	import engine 127.0.0.1:8788
}
```

The engines also serve `/v1/status` and `/v1/commands`: the dashboards' heartbeat reads and commands, answered only when signed with the bot's `STREAM_TOKEN_SECRET` (docs/CRYPTO.md, docs/STOCK.md). The dashboards call those over `host.docker.internal` (`ENGINE_URL`, §3.4), and the host agent's API the same way (§11), so neither faces the internet. Until 2026-11-07 the engine sites passed everything on, with `/host/*` going to the agent, for the dashboards on Vercel.

Until 2026-11-08 the sites had no access log and no ban list, and the engine sites used `handle` blocks. The Caddyfile before that change is `C:\Caddy\Caddyfile.bak-2026-11-08`.

After editing the Caddyfile (or the ban list), validate it, then reload:

```powershell
C:\Caddy\caddy.exe validate --config C:\Caddy\Caddyfile
C:\Caddy\caddy.exe reload --config C:\Caddy\Caddyfile --address 127.0.0.2:2019
```

Where Windows' Application Control blocks `caddy.exe` (it does in agent sessions), post the file to the admin API instead. Caddy refuses a config that doesn't load and keeps running the old one:

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.2:2019/load -ContentType text/caddyfile -InFile C:\Caddy\Caddyfile
```

**DNS**: both domains' DNS is at Vercel (nameservers `ns1`/`ns2.vercel-dns.com`, *Domains → the domain → DNS Records*). `@`, `www` and `engine` are A records to the server's public address, the home connection's; the router forwards ports 80 and 443 to this machine. The CAA records allow Let's Encrypt. A new site gets its certificate within seconds once its name points here: add it to the Caddyfile only then, because Caddy can't get one while the name points elsewhere, and its failed tries back off. Nothing updates the records if the home address changes: update them by hand.

**The repo**:

```powershell
cd C:\Users\colin\Documents\GitHub
git clone https://github.com/colinfran/marketbots.git
cd marketbots
git config core.autocrlf false        # the repo is LF only (.gitattributes)
Copy-Item .env.example .env
notepad .env                          # every secret and setting, in sections (§3)
```

**The wallet volume**: on this server `cryptomarketbot_kraken-paper` already exists and holds the live paper wallet (§6). Only on a brand-new server, create it once with `docker volume create cryptomarketbot_kraken-paper`; the engine creates the workspace on first boot.

---

## 3. The env file

### 3.1 One file, in sections

`.env` at the repo root holds every secret and setting of the stack: both engines, both dashboards, the database, the history and search services, and the host agent. It is git-ignored and kept out of Docker build contexts (`.dockerignore`); only its template, `.env.example`, is committed. Its sections:

| Section | Names | Read by |
| --- | --- | --- |
| SHARED | no prefix: the news and research keys, `OWNER_EMAIL`, useSend, the time zone, `HOST_API_SECRET`; `MONGODB_URI` for local dev only | both bots |
| CRYPTO | `CRYPTO_*` | the crypto engine and dashboard |
| STOCK | `STOCK_*` | the stock engine and dashboard |
| PREDICTION | `PREDICTION_*` | the prediction engine and dashboard (§12) |
| HISTORY | `HISTORY_*` | the history service (§3.6) |
| MONGO | `MONGO_*` | the database: its users' passwords (§3.8) |
| SEARCH | `SEARCH_PROXY_URL` | the search service (§3.7) |
| HOST | `FAN_CONTROL`, `VESYNC_*`, `HOST_*` | the host agent (§11.1) |

The code reads a bot's variables without the prefix: `CRYPTO_MONGODB_DB_NAME` is the crypto engine's and dashboard's `MONGODB_DB_NAME`. In each bot's section, the comments say which variables its engine reads, which its dashboard, and which both.

- **Containers**: compose reads `.env` by itself (for the `${…}` in `compose.yml`), and `compose.yml` gives each service only its own variables, renamed (§3.2, the dashboards' §3.4). An engine never sees the other bot's keys or the dashboards' secrets, and a dashboard never sees broker keys.
- **Local dev**: the `pnpm dev:*` scripts read `.env`, then `.env.local`, through `mb-env` (`packages/config/mb-env.mjs`), which renames them the same way (§3.5).
- **The host agent** reads `.env` directly (`node --env-file`); its names have no prefix (§11.1).

### 3.2 What each service gets

`compose.yml` lists every variable each service gets, and where from. Both engines get the SHARED section's news keys (`SEC_USER_AGENT`, `FINNHUB_API_KEY`, `FRED_API_KEY`, `BLS_API_KEY`) and research keys (`TAVILY_API_KEY`, `EXA_API_KEY`, `BRIGHTDATA_*`), and their own section's variables without the prefix. compose sets these itself; don't put them in `.env`:

| Variable | crypto-engine | stock-engine |
| --- | --- | --- |
| `MONGODB_URI` | `mongodb://crypto_engine:<MONGO_CRYPTO_ENGINE_PASSWORD>@mongo:27017/?authSource=admin&replicaSet=rs0` | `mongodb://stock_engine:<MONGO_STOCK_ENGINE_PASSWORD>@mongo:27017/?authSource=admin&replicaSet=rs0` |
| `STREAM_HOST` | `0.0.0.0` | `0.0.0.0` |
| `STREAM_PORT` | `8787` | `8788` |
| `SCRAPER_URL` | `http://scraper:8790` | `http://scraper:8790` |
| `LLM_URL` | `http://llm:8080` | `http://llm:8080` |
| `SEARCH_URL` | `http://search:8080` | `http://search:8080` |
| `LOG_DIR` | `/logs` | `/logs` |
| `HISTORY_URL` | `postgres://crypto_history:<HISTORY_CRYPTO_PASSWORD>@history:5432/crypto_history` | `postgres://stock_history:<HISTORY_STOCK_PASSWORD>@history:5432/stock_history` |

Crypto also gets `KRAKEN_OHLCVT_DIR=/data/ohlcvt`, the read-only mount of Kraken's history files (§6.5). `history` gets the three `HISTORY_*` passwords, under the names its image and `initdb.sh` read (`POSTGRES_PASSWORD`, `CRYPTO_HISTORY_PASSWORD`, `STOCK_HISTORY_PASSWORD`); `history-backup` gets only the superuser's, and `search` only `SEARCH_PROXY_URL`. `mongo` gets the six `MONGO_*` passwords and the two database names (`CRYPTO_DB`, `STOCK_DB`), for `docker/mongo/init.js` (§3.8); `mongo-backup` gets only `MONGO_BACKUP_PASSWORD`. The dashboards' variables are in §3.4.

A variable that isn't in `.env` reaches its container empty, and the engines read an empty value as unset, so the code's default applies. **A new variable** goes into `.env.example` and into the `environment` of each service that reads it in `compose.yml`: one that is only in `.env` reaches no container.

### 3.3 Rules

- One value per line, no trailing spaces. The engine trims stray `\r`.
- **A value containing `$`, a space or `#`** (a password, a sender like `CryptoMarketBot <no-reply@…>`) goes in single quotes: `CRYPTO_USESEND_FROM_EMAIL='CryptoMarketBot <no-reply@…>'`. Compose expands `$` in unquoted values; single quotes keep it literal for both compose and Node's `--env-file` (local dev, the host agent). The old `$$` escape doesn't work here: Node reads it as two dollar signs. The HISTORY and MONGO passwords go into URLs: keep them hex.
- compose finds `.env` in the project folder, so run compose from the repo root. Without the file every variable reaches the containers empty, and the engines stop at start (`Invalid engine environment`).
- **After editing** it, run `docker compose up -d <service>` for each service that reads what you changed (§3.2). That recreates the container with the new values; `restart` keeps the old ones.
- Never commit it or paste its contents anywhere. `docker compose config` without `--quiet` prints every value; don't share its output.

### 3.4 What each dashboard container gets

`crypto-web`, `stock-web` and `prediction-web` get their values from `.env` the way the engines do, under the names the code reads. compose sets the addresses itself. After changing one of these in `.env`, recreate the dashboard on its current image: `docker compose up -d --no-build crypto-web` (a few seconds of 502).

| Variable | crypto-web | stock-web | prediction-web | Notes |
| --- | --- | --- | --- | --- |
| `MONGODB_URI` | compose: `mongodb://crypto_web:<MONGO_CRYPTO_WEB_PASSWORD>@mongo:27017/?authSource=admin&replicaSet=rs0` | the same with `stock_web` | the same with `prediction_web` | its own user: reads its bot's database, writes only sign-ins, login rate limits and audit entries (§3.8) |
| `MONGODB_DB_NAME` | `CRYPTO_MONGODB_DB_NAME` | `STOCK_MONGODB_DB_NAME` | `PREDICTION_MONGODB_DB_NAME` | `cryptomarketbot`, `stockmarketbot`, `predictionmarketbot` |
| `SITE_URL` | `CRYPTO_SITE_URL`, else `https://cryptomarketbot.app` | `STOCK_SITE_URL`, else `https://stockmarketbot.app` | `PREDICTION_SITE_URL`, else `https://predictionmarketbot.app` | sign-in links point here; sign in only on this origin |
| `ENGINE_STREAM_URL` | `CRYPTO_ENGINE_STREAM_URL` | `STOCK_ENGINE_STREAM_URL` | `PREDICTION_ENGINE_STREAM_URL` | the browser's stream through Caddy: `wss://engine.<domain>/v1/stream` |
| `ENGINE_URL` | compose: `http://crypto-engine:8787` | compose: `http://stock-engine:8788` | compose: `http://prediction-engine:8791` | where the dashboard's server calls the engine's signed `/v1/status` and `/v1/commands` (the host's loopback port); without it, the stream URL's origin |
| `STREAM_TOKEN_SECRET` | `CRYPTO_STREAM_TOKEN_SECRET` | `STOCK_STREAM_TOKEN_SECRET` | `PREDICTION_STREAM_TOKEN_SECRET` | the engine's own value, so the two can't drift |
| `BETTER_AUTH_SECRET` | `CRYPTO_BETTER_AUTH_SECRET` | `STOCK_BETTER_AUTH_SECRET` | `PREDICTION_BETTER_AUTH_SECRET` | 32+ characters; changing it signs you out everywhere |
| `OWNER_EMAIL` | `OWNER_EMAIL` | `OWNER_EMAIL` | `OWNER_EMAIL` | the only address that can sign in; required, no default |
| `USESEND_API_KEY`, `USESEND_BASE_URL` | the same names | the same names | the same names | the useSend key and its instance's URL; required, no defaults |
| `USESEND_FROM_EMAIL` | `CRYPTO_USESEND_FROM_EMAIL` | `STOCK_USESEND_FROM_EMAIL` | `PREDICTION_USESEND_FROM_EMAIL` | the verified sender; required, no default |
| `DISCORD_WEBHOOK_URL` | `CRYPTO_DISCORD_WEBHOOK_URL` | `STOCK_DISCORD_WEBHOOK_URL` | `PREDICTION_DISCORD_WEBHOOK_URL` | optional: unhandled dashboard errors go to the engine's Discord channel |
| `HOST_API_URL` | compose: `http://host.docker.internal:8789` | the same | the same | the host agent's API for Admin → Server (§11); `.env`'s own `HOST_API_URL` is for local dev |
| `HOST_API_SECRET` | `HOST_API_SECRET` | `HOST_API_SECRET` | `HOST_API_SECRET` | the agent's own value; without it, Admin → Server shows the agent offline |

- `NEXT_PUBLIC_DISPLAY_TIMEZONE` is a build argument, not a runtime variable: `next build` writes `NEXT_PUBLIC_*` values into the code. compose passes `.env`'s value (default `America/Los_Angeles`); after changing it, rebuild both dashboards (§8.2).
- Nothing else reaches a dashboard: no broker or AI keys, no other bot's values.

### 3.5 Local dev overrides

`.env.local` (git-ignored) is read after `.env`, under the same names, and its values win. Local engines must not touch live state.

**The database for local dev** is `mongo-dev` (`docker compose --profile dev up -d mongo-dev`): MongoDB on 127.0.0.1:27018, a one-member replica set (Better Auth's sign-in needs one) without auth, in its own volume, never the live data. The live `mongo` has no host port, so nothing on the host can reach it. `.env`'s `MONGODB_URI` still points at the retired Azure cluster (its `_dev` databases) until the owner deletes it; then it becomes mongo-dev's, `MONGODB_URI=mongodb://127.0.0.1:27018/?directConnection=true` (as in `.env.example`). Keep the `_dev` names below either way:

```ini
# .env.local
CRYPTO_MONGODB_DB_NAME=cryptomarketbot_dev
CRYPTO_DISCORD_WEBHOOK_URL=
STOCK_MONGODB_DB_NAME=stockmarketbot_dev
STOCK_DISCORD_WEBHOOK_URL=
STOCK_ALPACA_API_KEY=fake-key
STOCK_ALPACA_SECRET_KEY=fake-secret
```

- `mb-env <bot>` gives a dev process the variables without a bot prefix under their own names (the HISTORY, MONGO, SEARCH and HOST ones too, which it doesn't read) and its bot's without the prefix, a bot's winning over a shared one of the same name; the other bot's are left out. The shell's own variables win over both files.
- On a database with the live names a local engine would start fresh books, and a local crypto engine would reset its CLI workspace to match: keep the `_dev` names.
- A local engine keeps no history (only `compose.yml` builds `HISTORY_URL`, and `history` has no host port) and runs no AI (`LLM_URL` too is set only by compose), so it spends none of the research allowances.
- A local stock engine with the live keys would knock out the live engine's market data (one connection per account). With fake keys it boots and logs Alpaca auth errors.
- A local crypto engine needs the Kraken CLI on `PATH` (or `CRYPTO_KRAKEN_CLI_PATH` in `.env.local`) and uses that machine's own CLI workspace, never the server's volume.
- A local dashboard sends its commands to the engine at `ENGINE_STREAM_URL`'s origin (`ENGINE_URL` is set only by compose): with the live stream URL and secret, those are real commands the live engine executes.

### 3.6 The history passwords

The HISTORY section holds the history service's three passwords:

| Variable | What |
| --- | --- |
| `HISTORY_POSTGRES_PASSWORD` | the Postgres superuser: creates the databases on the first start, and runs the nightly backup |
| `HISTORY_CRYPTO_PASSWORD` | the `crypto_history` role, which owns the `crypto_history` database and nothing else |
| `HISTORY_STOCK_PASSWORD` | the `stock_history` role, likewise |
| `HISTORY_PREDICTION_PASSWORD` | the `prediction_history` role, likewise (created by hand on the existing volume, §12.3) |

compose builds each engine's `HISTORY_URL` from its bot's password (§3.2), so an engine can reach only its own database, and its URL can't drift from the password.

- The passwords take effect when the `history-data` volume is created (the first start, by `packages/history/docker/initdb.sh`). Changing one in `.env` afterwards changes nothing until Postgres changes too: `docker compose exec history psql -U postgres -c "alter role crypto_history password '…'"`, then the value in `.env`, then `docker compose up -d crypto-engine` (and `history history-backup` for the superuser's).
- Generate them like the other secrets (§1). They go into a URL as they are: keep them hex.
- Without its bot's password an engine's `HISTORY_URL` has none, and the history store refuses it: the engine keeps trading and retries every minute (§10).

### 3.7 The search accounts

Research's search accounts (§9):

| Variable | Section | Read by | What |
| --- | --- | --- | --- |
| `SEARCH_PROXY_URL` | SEARCH | `search` | The residential proxy (Evomi) for the paid search engine: `http://<user>:<password>_country-US@core-residential.evomi.com:1000`. Evomi's dashboard shows `host:port:user:password`, which doesn't work here. `_country-US` (an Evomi option, after the password) keeps the exits in the US. Percent-encode special characters in the password. Without it, the paid engine goes direct, and our IP is blocked by it. |
| `TAVILY_API_KEY` | SHARED | both engines | Tavily's search API, one key for both bots. Without it, research skips Tavily. |
| `EXA_API_KEY` | SHARED | both engines | Exa's search API, likewise. |
| `BRIGHTDATA_API_KEY` | SHARED | both engines | Bright Data's API key, likewise. |
| `BRIGHTDATA_ZONE` | SHARED | both engines | Bright Data's SERP zone; unset, `serp_api1`. |

- The proxy is billed per GB, and the search APIs have monthly allowances, so research uses them sparingly and paces them (§9).
- At start, `packages/wire/docker/searxng-start.sh` writes the proxy URL into a copy of the settings in the container's `/tmp`; the committed `searxng.yml` holds only a placeholder.
- After changing one, recreate whatever reads it: `docker compose up -d search` for the proxy, `docker compose up -d crypto-engine stock-engine` for the search APIs.

### 3.8 The MongoDB passwords

The MONGO section holds a password for each of the database's users. `docker/mongo/init.js` creates the users with them (§6.6), and compose builds each service's `MONGODB_URI` from its own, so a URL can't drift from its password:

| Variable | User | Can |
| --- | --- | --- |
| `MONGO_ROOT_PASSWORD` | `root` | everything: `init.js`, restores and maintenance by hand |
| `MONGO_CRYPTO_ENGINE_PASSWORD` | `crypto_engine` | read and write `cryptomarketbot` (`readWrite`), nothing else |
| `MONGO_STOCK_ENGINE_PASSWORD` | `stock_engine` | read and write `stockmarketbot`, nothing else |
| `MONGO_PREDICTION_ENGINE_PASSWORD` | `prediction_engine` | read and write `predictionmarketbot`, nothing else |
| `MONGO_CRYPTO_WEB_PASSWORD` | `crypto_web` | role `crypto_dashboard`: read `cryptomarketbot`; insert into `audit_log`; read, insert and update `login_attempts`; read, insert, update and delete `web_bans` (the rate limit's bans, §8.6) and the four `auth_*` collections; list the databases and their sizes (Admin → System's storage card) |
| `MONGO_STOCK_WEB_PASSWORD` | `stock_web` | role `stock_dashboard`: the same on `stockmarketbot` |
| `MONGO_PREDICTION_WEB_PASSWORD` | `prediction_web` | role `prediction_dashboard`: the same on `predictionmarketbot` |
| `MONGO_BACKUP_PASSWORD` | `backup` | the `backup` role: `mongo-backup`'s dumps |

- A dashboard that was broken into can't change the books or read the other bot. A new write in a dashboard's code needs its privilege in `init.js` too, or it fails with `Unauthorized`.
- Generate them like the other secrets (§1), hex.
- **After changing one** in `.env`: `docker compose up -d mongo` (it reads them from its environment; a few seconds' pause for both bots), then `docker compose exec mongo mongosh --quiet /etc/mongo/init.js`, which sets every user's password to `.env`'s, then recreate what uses the changed one (`docker compose up -d --no-build crypto-engine`, `crypto-web`, `mongo-backup`…). `init.js` signs in as root with `MONGO_ROOT_PASSWORD`: change root's by hand first (`db.getSiblingDB("admin").changeUserPassword("root", …)` as root), then the value in `.env`.
- Without its password a service's URL has none: MongoDB refuses it, and the engine retries (`MongoDB connection failed; retrying`).

---

## 4. Build and start (first time)

```powershell
docker volume inspect cryptomarketbot_kraken-paper   # must exist: the paper wallet (§6)
docker compose config --quiet                       # checks compose.yml and .env; silent when fine
# The database first, only on a new server (§6.6): an empty volume, the replica set and users.
docker volume create marketbots_mongo-data
docker compose up -d mongo mongo-backup
docker compose exec mongo mongosh --quiet /etc/mongo/init.js   # "done"; run it again if mongo was still starting
docker compose restart mongo-backup                 # its first backup, now that its user exists
# Then everything else.
docker compose build                                # several minutes the first time
docker compose up -d                                # the engines, dashboards, scraper, history, the backups, llm (the first start downloads its 12 GB model, §9)
docker compose ps                                   # engines "healthy" within ~90 s (crypto) / ~60 s (stock), dashboards within ~30 s
.dockerwebinstall-autodeploy.ps1                  # administrator PowerShell: the dashboards deploy on each commit from now on (§8)
```

On this server the database volume holds the live books: never create it again, and never start the crypto engine on an empty one (§6.6). On a new server with a backup, restore it (§6.6) before the first `up`.

During the crypto build you should see the Kraken CLI download, its **checksum verified**, and `kraken 0.4.1` from the `RUN kraken --version` step. If the build stops there, the CLI can't run on the image.

Expected first log lines (`docker compose logs -f crypto-engine`, JSON), in this order:

1. `starting CryptoMarketBot engine` (stock: `starting StockMarketBot engine`)
2. `engine lease acquired`
3. `stream server listening` (port 8787 / 8788)
4. `engine running`

There should be no `"level":"error"` lines. Then run the checks in §5.3 and §5.4.

---

## 5. Everyday operations

### 5.1 Deploy

Run the gate on the commit you deploy first: `pnpm typecheck && pnpm test && pnpm lint && pnpm build` (see [AGENTS.md](../AGENTS.md)). Windows PowerShell 5.1 has no `&&`: run the four one by one there, or use Git Bash.

```powershell
git pull
docker compose up -d --build stock-engine      # rebuilds and recreates only the stock engine
docker compose up -d --build crypto-engine     # only the crypto engine
docker compose up -d --build scraper           # both bots' headless sources pause for a few seconds
docker compose up -d history history-backup    # the history store (engines buffer bars and retry meanwhile)
docker compose up -d llm                       # the local model server, after a change to its service (summaries pause ~1 min)
docker compose up -d search                    # the search service for local research (a few seconds)
docker compose up -d mongo mongo-backup        # the database: both bots wait for it for a few seconds (below)
```

The dashboards deploy themselves: every commit on `main` here (and a `git pull` that moves it) starts the `Web deploy` task, which builds them from a clean checkout of the commit (§8). By hand: `Start-ScheduledTask -TaskPath 'marketbots\x27 -TaskName 'Web deploy'`, or `node docker/web/autodeploy.mjs` to watch it.

**Never `docker compose up -d --build` without service names.** It would rebuild and restart the dashboards from this working tree, work in progress included, and recreate every service whose config changed, `mongo` and both engines too.

- Naming the service is how you deploy one bot without touching the other. Shared code (`packages/*`) is compiled into each image at build time, so a change there reaches an engine only when that engine is rebuilt.
- **Stock**: any time, market hours included; pick a moment when the agent isn't in an episode (the Agent page's live feed shows no model call running). Stops rest at Alpaca; options exits wait for the engine, which is back in about a minute.
- **Crypto**: pick a moment when the agent isn't in an episode. Stops are watched only by the engine; it is back in about a minute.
- A stop is graceful (30 s grace period): the engine releases its lease, so the new container takes over at once.
- **History**: any time. While it's down the engines keep up to 50,000 bars each in memory and copy the news they missed when it's back; trading never waits for it.
- **llm**: any time. Recreating it reloads the model (~1 minute), during which the summaries back off and retry; trading never waits for it.
- **mongo**: only at a quiet time, between agent episodes of both bots: recreating it stops both bots' database for a few seconds (`stop_grace_period` 60 s). The engines retry and carry on; a dashboard page that loads meanwhile fails. A deploy of anything else never touches it (no `depends_on`).
- **The dashboards**: any time; a deploy never touches trading. An app whose image changed is swapped in a few seconds (Caddy answers 502 meanwhile); one whose image didn't change keeps running.
- **The host agent** isn't in compose: it is built and restarted on Windows (§11.3).
- **The landing page** deploys on Vercel when the owner pushes `main` (§8.5).

### 5.2 Status, logs, restart

```powershell
docker compose ps                                          # every service and its health
docker compose logs -f --since 1h crypto-engine            # follow one engine
docker compose logs --since 1h crypto-web                  # a dashboard: its server errors (they also go to Discord)
docker compose logs --since 24h stock-engine | Select-String '"level":"error"'
Get-Content logs\crypto-engine\2026-10-27.log -Tail 50 -Wait   # the history, across deploys (below)
Select-String '"level":"error"' logs\stock-engine\*.log    # every error in the kept history
docker compose restart stock-engine                        # same image, same env
docker compose up -d stock-engine                          # after editing a STOCK_ value in .env
docker compose stop crypto-engine                          # one engine; the other keeps running
docker compose start crypto-engine
docker stats --no-stream marketbots-crypto-engine marketbots-stock-engine marketbots-crypto-web marketbots-stock-web marketbots-mongo marketbots-scraper
```

- Containers come back on their own after a crash or a reboot (`restart: unless-stopped`) once Docker Desktop is running. A container stopped by hand stays stopped across reboots.
- `docker compose down` stops and removes every container in the stack, both engines and the database included. Volumes survive it. **Never add `-v`** (§6).
- Logs are JSON lines. Docker's copy is capped per container at 5 × 10 MB (scraper 3 × 10 MB), and it goes when the container is replaced, so at every deploy.
- The dashboards' and the database's logs are only in Docker's copy. The engines also append every line to `logs\<service>\<UTC date>.log` in the repo folder (`LOG_DIR`; git-ignored, on the Windows disk). A deploy, a Docker reset or a WSL reset leaves it alone: the new container carries on in the same day's file. Files older than 90 days are deleted, and a day's file stops at 25 MB (Docker's copy still gets every line). The scraper's logs are only in Docker's copy.

### 5.3 Health endpoints

```powershell
curl.exe http://127.0.0.1:8787/healthz     # {"ok":true}     liveness; the Docker healthcheck uses it
curl.exe http://127.0.0.1:8787/readyz      # {"ready":true}  200 once trading-ready, else 503 {"ready":false}
curl.exe http://127.0.0.1:8788/healthz
curl.exe http://127.0.0.1:8788/readyz
curl.exe https://engine.cryptomarketbot.app/healthz     # through Caddy, from any machine
curl.exe https://engine.stockmarketbot.app/healthz
curl.exe -sI http://127.0.0.1:3101/robots.txt          # a dashboard: 200 (needs neither the database nor the engine); 3102 for stock
curl.exe -sI https://cryptomarketbot.app/                # through Caddy
```

The database publishes no port. `docker compose ps mongo` shows its health (a `ping` every 30 s); a look inside: §6.6.

The scraper publishes no port. Its health, from inside its container:

```powershell
docker compose exec scraper node -e "fetch('http://127.0.0.1:8790/health').then(r=>r.text()).then(console.log)"
```

The detailed view (every dependency, data freshness, AI calls) is each dashboard's **Admin → System**, fed by the engine's heartbeat, which the dashboard's server reads from the engine's `GET /v1/status` (signed with `STREAM_TOKEN_SECRET`, so it can't be curled; nothing of it is stored). The dashboards' "today" counts (AI calls on Admin and the Live page's engine card, episodes on the agent card, news triggers on Admin and News) are the viewer's own day: the page reads the times of the last 26 hours from `ai_calls`, `agent_episodes` and `wire_triggers` and the browser counts those since its local midnight (`@mb/ui/local-day-count`), where the engine's heartbeat counts the bot's day (crypto UTC, stock New York's; stock's JSON `/api/status` still gives the heartbeat's `episodes_today`). The agent card's "last" episode is the later of the latest stored episode and the heartbeat's `last_episode_at`, which the engine keeps in memory: null from a restart until the next episode ends. Every news source's health, with its errors when you're signed in, is on the dashboard's **News** page; Admin → System has a one-line summary.

### 5.4 After a deploy

- [ ] `docker compose ps` shows the engine `healthy`; `/readyz` says `{"ready":true}`.
- [ ] The logs show `engine lease acquired` and `engine running`, and no `"level":"error"` lines.
- [ ] Admin → System is green, and the news source count is about what it was before.
- [ ] The dashboard shows the engine *Running*, and the header's stream indicator ticks.
- [ ] Optional: *Pause* → *Paused* within ~3 s; *Resume* → *Running*.

After a dashboard deploy:

- [ ] `logsautodeploy<UTC date>.log` says `deployed` (or `unchanged`) for each app, and `docker compose ps` shows it `healthy`.
- [ ] The site loads, the header's stream indicator ticks, and Admin → System shows the engine.
- [ ] No *Server error* alert in the bot's Discord channel.

### 5.5 Memory caps

The Docker VM has 15.5 GiB and the other stacks use ~3.5 GiB of it. Every service here is capped. A dashboard image build (`next build`) takes 1–2 GB more for a minute or two.

| Service | Limit | Expected |
| --- | --- | --- |
| `crypto-engine` | 1 GB | ~0.35 GB |
| `stock-engine` | 2 GB (was 768 MB, then 1 GB for headroom at the open with ~1,500 tracked symbols; raised on 2026-11-17 after three heap-out-of-memory crashes, 39 to 60 hours after each start). Node's heap limit is half the cap: 1,048 MB | 0.3–0.5 GB |
| `scraper` | 1 GB | 0.15 GB idle, up to 0.5 GB while rendering |
| `llm` | 6 GB RAM, 6 CPUs | ~2.5 GB at start, up to ~4.5 GB with its prompt cache (capped at 2 GB); ~6.8 GB of GPU memory on each card, always (§9) |
| `llm-model` | 256 MB | not running: only when you fetch a model file (§9), and removed when done |
| `search` | 512 MB | ~0.2 GB |
| `history` | 2 GB (`shared_buffers` 512 MB, tuned for that) | 0.6–1.2 GB, mostly cache |
| `history-backup` | 256 MB | a few MB; more for a minute at 10:30 UTC |
| `crypto-web`, `stock-web`, `prediction-web` | 512 MB each | 150–250 MB each |
| `prediction-engine` | 1 GB | (§12) |
| `mongo` | 1.5 GB (WiredTiger cache 0.5 GB) | ~0.3–0.6 GB for ~0.2 GB of data |
| `mongo-backup` | 512 MB | a few MB; more for a minute at 11:00 UTC |
| `mongo-dev` | 512 MB (cache 0.25 GB) | not running unless started for local dev |

Check with `docker stats --no-stream` (§5.2).

### 5.6 Settings

Live trading settings (risk, AI models and timeouts, news engine, schedule) live in MongoDB and change only as an audited `settings.update` command: from the dashboard's **Admin** page, or sent by an agent to the engine's signed `POST /v1/commands` once the owner has approved the change ([AGENTS.md](../AGENTS.md) rule 3). `.env` holds only first-boot defaults such as `STOCK_STARTING_CAPITAL`; changing those, or `DEFAULT_SETTINGS` in code, doesn't change a running bot.

### 5.7 Starting over

- **Crypto**: Admin → *Reset paper wallet*. It resets the CLI wallet and the books together. Don't delete the volume by hand: the books in MongoDB would no longer match.
- **Stock**: reset the paper account in the Alpaca dashboard. For a clean history, also drop the `stockmarketbot` database (as root, §6.6) before restarting the engine.

---

## 6. The paper wallet volume

The crypto bot's Kraken CLI paper wallet (balances and trade journal) lives in the Docker volume `cryptomarketbot_kraken-paper`, mounted at `/data/kraken`. The old `cryptomarketbot` compose project created it, and `compose.yml` references it under its exact name:

```yaml
volumes:
  kraken-paper:
    external: true
    name: cryptomarketbot_kraken-paper
```

- **Never let compose create a new one.** Compose prefixes volume names with the project name: without `external`, this stack would create an empty `marketbots_kraken-paper`, and the engine would start a new wallet while the books in MongoDB have history (Discord alert: *Paper wallet was recreated*). With `external`, a missing volume stops compose with `external volume "cryptomarketbot_kraken-paper" not found` instead. Don't "fix" that by creating an empty volume: find out what happened, and restore a backup (§6.2).
- **Never point it at another database.** On a fresh database the engine resets the wallet to match (log: `paper workspace reset to match a fresh database`). `MONGODB_DB_NAME` stays `cryptomarketbot`; test images get a copy of the volume (§6.3).
- **Never remove it.** No `docker volume rm`, and no `down -v` in either project: in the old `cryptomarketbot` project it is a regular volume, so `docker compose -p cryptomarketbot down -v` would delete it.
- Copying it to a `marketbots_` name is optional cleanup for later.

Check that the engine has the right volume:

```powershell
docker inspect marketbots-crypto-engine --format '{{json .Mounts}}'   # "Name":"cryptomarketbot_kraken-paper", "Destination":"/data/kraken"
```

### 6.1 Look inside the wallet

```powershell
docker compose exec crypto-engine kraken --version
docker compose exec crypto-engine kraken workspace show cryptomarketbot -o json
docker compose exec crypto-engine kraken paper balance -o json
docker compose exec crypto-engine kraken paper history -o json
```

**Don't place manual trades in this workspace.** The engine imports them during reconciliation. To experiment by hand, use another workspace, e.g. `kraken paper buy BTCUSD 0.001 --workspace scratch`.

### 6.2 Back up and restore

The `wallet-backup` service backs the volume up automatically: once when it starts, then daily at 10:00 UTC, into `backups\kraken\kraken-paper-<UTC timestamp>.tgz` in the repo folder (git-ignored, on the Windows disk, so it survives a Docker or WSL reset). The newest 14 are kept. Check it with `docker logs marketbots-wallet-backup`. The wallet is small (a few KB).

An extra backup right now, e.g. before risky work: `docker compose restart wallet-backup`.

The CLI writes its journal during a trade, so a backup taken mid-trade could catch a half-written line. For a copy that is certainly consistent, run `docker compose stop crypto-engine` first, `docker compose restart wallet-backup`, then `docker compose start crypto-engine`.

Restore only as a last resort (the volume is gone or damaged). The wallet goes back to the backup's point while MongoDB keeps every later fill, so unless nothing traded since, expect *Books vs wallet: mismatch*; *Reset paper wallet* is the clean way out of that. From the repo folder:

```powershell
docker compose stop crypto-engine
docker volume create cryptomarketbot_kraken-paper      # only if it no longer exists
docker run --rm -v cryptomarketbot_kraken-paper:/data -v ${PWD}\backups\kraken:/backup busybox sh -c "rm -rf /data/* && tar xzf /backup/kraken-paper-<stamp>.tgz -C /data"
docker compose up -d crypto-engine
```

### 6.3 Boot-testing new images against a copy

`compose.smoke.yml` (project `marketbots-smoke`) boots the new engine and dashboard images beside the live stack: a throwaway MongoDB in memory (the live version, a one-member replica set, no auth), its own history store in memory (databases `crypto_staging` and `stock_staging`), the engines on loopback ports 18787 and 18788 and the dashboards on http://127.0.0.1:13101 and http://127.0.0.1:13102 (the public view: no sign-in there), a **copy** of the wallet volume, fake Alpaca keys, and no AI, Discord, email or news keys. Use it before deploying a change to engine startup, a Dockerfile or `compose.yml`, and as the preview of a dashboard change (what Vercel's preview deployments were). Its header has the commands:

```powershell
docker compose build                                   # builds the images; running containers are not touched (dashboards: §8.4)
docker compose -f compose.smoke.yml up -d
docker compose -f compose.smoke.yml logs -f crypto-engine
docker compose -f compose.smoke.yml down
docker volume rm marketbots-smoke_wallet
```

Never `down -v` there: that file also declares the live wallet volume (as `external`, but there is no reason to rely on that).

### 6.4 The history store's volume and backups

The history store (docs/plans/LOCAL-AI.md §6) keeps its data in the `marketbots_history-data` volume, inside Docker's disk on C:. A Docker or WSL reset loses it, and `down -v` would delete it, like the wallet.

- **What can be lost safely:** the 1-minute bars. The backfills fetch them again.
- **What can't:** the news archive (`news_items`, `news_triggers`). MongoDB deletes wire items after `wire.retention_days` (30), so the archive is the only copy of older news. `history-backup` dumps those two tables from both databases into `backups\history\<db>-<UTC timestamp>.sql.gz` in the repo folder (git-ignored, on the Windows disk): once when it starts, then daily at 10:30 UTC. The newest 7 per database are kept. Check it with `docker logs marketbots-history-backup`; an extra backup now: `docker compose restart history-backup`.

Look inside:

```powershell
docker compose exec history psql -U postgres -d crypto_history -c "select count(*), min(first_seen_at), max(first_seen_at) from news_items"
docker compose exec history psql -U postgres -d stock_history -c "select symbol, count(*), max(t) from bars_1m group by 1 order by 2 desc limit 10"
```

Restore the news archive into a fresh volume (the engines recreate everything else; stop the bot's engine first, so its first copy doesn't run while you restore):

```powershell
docker compose stop crypto-engine
docker compose up -d history                       # a new volume runs the init script: empty databases
docker compose exec history psql -U crypto_history -d crypto_history -c "select 1"   # wait until it answers
docker compose up -d crypto-engine                 # migrates (creates the tables), then copies what MongoDB still has
Get-Content backups\history\crypto_history-<stamp>.sql.gz -AsByteStream -Raw | docker compose exec -T history sh -c "gunzip | psql -U postgres -d crypto_history -v ON_ERROR_STOP=0"
```

The dumps hold only the rows, as `INSERT … ON CONFLICT DO NOTHING`: the tables must exist (the engine's migrations create them), rows the engine has already copied are skipped, and the older ones go in. Restoring a dump never touches the bars.

### 6.5 Kraken's history files (crypto backfill)

The crypto engine fills its history store from Kraken's downloadable OHLCVT history ([support article](https://support.kraken.com/hc/en-us/articles/360047124832)): every universe pair's 1-minute and daily bars since its first trade. They sit in `data\kraken-ohlcvt\` in the repo folder (git-ignored, on C:):

| Path | What |
| --- | --- |
| `Kraken_OHLCVT_Full.zip` | the full history, 9.5 GB, checked against Kraken's SHA-256 (the cut of 2026-10-06 runs to 2026-09-30) |
| `Kraken_OHLCVT_<year>Q<n>.zip` | a quarter's update |
| `altnames.txt` | the universe pairs' Kraken names (`XBTUSD`…), one per line |
| `csv\full\`, `csv\<year>Q<n>\` | each archive's `<altname>_1.csv` and `<altname>_1440.csv` for those pairs (2.4 GB), mounted read-only at `/data/ohlcvt` |

The engine runs three jobs, one step at a time, shown on Admin → System under *History store*:

- `kraken_files` imports every CSV once (resuming from its saved position after a restart);
- `kraken_gap` then rebuilds the minutes between the last file and the first live bar from the public Trades endpoint, one request every 4 s through the engine's own paced client (a few hours for 30 pairs);
- `kraken_daily` refreshes the daily bars from the OHLC endpoint every day.

**Adding a quarter** (Kraken publishes one a few days after it ends), or pairs added to the universe: download the zip, put the new pairs in `altnames.txt`, extract into `csv\<year>Q<n>\` (the command below does both archives; a pair missing from one is skipped), then `docker compose restart crypto-engine` so `kraken_files` picks up the new files.

```powershell
curl.exe -fLo data\kraken-ohlcvt\Kraken_OHLCVT_2026Q4.zip https://assets.kraken.com/marketing/institutions/Kraken_OHLCVT_2026Q4.zip
docker run --rm -v ${PWD}\data\kraken-ohlcvt:/in:ro -v ${PWD}\data\kraken-ohlcvt\csv:/out alpine:3.20 sh -c 'apk add -q unzip; f=""; for a in $(cat /in/altnames.txt); do f="$f ${a}_1.csv ${a}_1440.csv"; done; mkdir -p /out/2026Q4; unzip -qoj /in/Kraken_OHLCVT_2026Q4.zip $f -d /out/2026Q4; chmod -R a+rX /out'
```

The `chmod` matters: `unzip` restores the archive's modes (0600, owned by root), which the engine's non-root user can't read (`kraken_files` fails with `EACCES`).

The archives can be deleted once extracted; the CSVs can be deleted once `kraken_files` is done (Admin → System), but the next quarter's import needs only its own folder anyway.

### 6.6 The database volume and its backups

Both bots' MongoDB data, the books (accounts, positions, orders, fills, decisions), the settings, the audit log, the events and the news, lives in the volume `marketbots_mongo-data`, inside Docker's disk on C:. `compose.yml` declares it `external`, like the wallet: compose never creates it, and a missing volume stops `docker compose up mongo` with `external volume "marketbots_mongo-data" not found`. Don't "fix" that with an empty volume: find out what happened, and restore a backup (below).

- **Never remove it.** No `docker volume rm`, no `down -v` ([AGENTS.md](../AGENTS.md) rule 6).
- **Never start the crypto engine on a database without its books.** To it, a missing `accounts` document means a fresh database, and it resets the paper wallet to match (§6). Before it starts on a restored or new database, check that the document is there (below).
- It is a named volume (ext4 inside Docker's disk), never a bind mount from the Windows disk: MongoDB needs real fsync and file locking.
- **A 32 GB budget**, the old Azure free tier's size (`DB_STORAGE_BUDGET_BYTES` in `@mb/core/db`; the owner's choice, 2026-11-08). MongoDB can't cap its own size, so it is a budget, not a cap: nothing is refused at it. Admin → System's *Database storage* card shows both bots' databases against it (red from 80%), and each dashboard checks it hourly (and a minute after it starts) and alerts on its bot's Discord channel at 80% and 90%, then once a day while above (`@mb/web-kit/storage`, started from `instrumentation.ts`). Both databases took 171 MB on 2026-11-08: the high-volume collections expire on their own (TTL indexes). The hard limit is the disk: the card also shows Docker's disk, which is a file on C:, so C:'s free space (Admin → Server) is what runs out.
- **MongoDB 8.0 refuses to start on Linux kernels 6.19 through 7.0.13** (a TCMalloc incompatibility), and Docker Desktop brings its own kernel. Before updating Docker Desktop, check the kernel it would bring; after an update, `docker info --format "{{.KernelVersion}}"` (6.18.54 on 2026-11-07).

**The server** (`mongo`): MongoDB 8.0.34, the official image pinned by digest, as a single-member replica set `rs0` (Better Auth's sign-in writes use transactions, which need one), with auth on and network compression off (CVE-2025-14847). `docker/mongo/start.sh` writes a fresh keyFile to tmpfs at every start (a replica set with auth needs one; with a single member nothing else reads it), then runs the image's entrypoint. It runs as the image's `mongodb` user with a read-only root and no capabilities, on the internal `db` network only: no host port, no internet. Every client connects to `mongo:27017` with `replicaSet=rs0`.

**The users** (`docker/mongo/init.js`, idempotent): it initiates the replica set, creates `root`, a role per dashboard and a user per engine, dashboard and the backup (§3.8), and sets every password to `.env`'s. On a new volume it uses the localhost exception (no user yet, and a connection from inside the container); after that it signs in as root. It prints each role and user it set, never a password:

```powershell
docker compose exec mongo mongosh --quiet /etc/mongo/init.js
```

**Backups:** `mongo-backup` dumps the whole server with `mongodump --oplog`, one consistent snapshot of both databases with their users and roles, into `backupsmongomongo-<UTC timestamp>.archive.gz` in the repo folder (git-ignored, on the Windows disk, so it survives a Docker or WSL reset): once when it starts (retried every 5 minutes until it works), then daily at 11:00 UTC. The newest 14 are kept. Check it with `docker logs marketbots-mongo-backup`; an extra backup now, e.g. before risky work: `docker compose restart mongo-backup`. At worst, a lost volume costs the paper history since the last backup.

**Look inside** (Git Bash or PowerShell 7; Windows PowerShell 5.1 drops the inner quotes). The root password comes from the container's own environment, so it never shows on screen:

```bash
docker compose exec mongo sh -c 'mongosh --quiet -u root -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin'            # a shell as root
docker compose exec mongo sh -c 'mongosh --quiet -u root -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin cryptomarketbot --eval "db.accounts.countDocuments()"'   # 1 or more, never 0
```

**Restore** only as a last resort. Everything written since the backup is lost, and crypto's books go back to that moment while the wallet keeps every later trade: unless nothing traded since, expect *Books vs wallet: mismatch* (§10). From the repo folder, in Git Bash:

```bash
docker compose stop crypto-engine stock-engine crypto-web stock-web
# Only if the volume is gone: an empty one, with the replica set and users (§4).
docker volume create marketbots_mongo-data && docker compose up -d mongo
docker compose exec mongo mongosh --quiet /etc/mongo/init.js
# The backup over what is there (--drop): both databases, users and roles, as of the snapshot.
docker compose exec -T mongo sh -c 'mongorestore --quiet -u root -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin --gzip --archive --oplogReplay --drop' < backups/mongo/mongo-<stamp>.archive.gz
docker compose exec mongo mongosh --quiet /etc/mongo/init.js   # the passwords back to .env's, if one changed since
# Check crypto's accounts document (above), then:
docker compose up -d --no-build crypto-engine stock-engine crypto-web stock-web
docker compose restart mongo-backup
```

One bot's database only: add `--nsInclude "stockmarketbot.*"` and leave out `--oplogReplay`, with only that bot's engine and dashboard stopped.

### 6.7 Alpaca's history (stock backfill)

The stock engine fills its history store from Alpaca's SIP bars (all exchanges; the free plan serves them once they're 15 minutes old) with its own key, inside the engine: never run a second process with the live key (§1). Two jobs share one pacer, at most one request every 2 s (30 a minute, a fifth of the engine's REST budget):

- `alpaca_daily`: daily bars since 2016 for the scan universe (~1,500), the benchmarks, the index ETFs and holdings, 50 symbols a request (about 15 minutes); then once a day the last 10 days again, and the full history of any symbol new to the universe.
- `alpaca_minute`: 1-minute bars since 2016, extended hours included, for the top 300 of the scan universe by dollar volume plus the benchmarks and holdings, one symbol at a time (about two days); then once a day the last 3 days again, which replaces the live feed's IEX-only minutes with SIP's.

Both resume after a restart. Progress is on Admin → System under *History store*. Nothing to download by hand.


---

## 7. The swap from the old stacks

Both engines moved from their old compose projects (`stockmarketbot`, `cryptomarketbot`) to this stack on 2026-10-26, stock first. The procedure stays here for reference, and the rollback for as long as the old containers exist.

**Before:**
- The images are built (`docker compose build`) and boot-tested (§6.3).
- `.env.crypto` / `.env.stock` are filled in (the old server `.env` values, same names).
- No seed run is scheduled or running, and no cycle is running (Admin).
- **Stock**: a weekend or after 20:00 ET. Stops rest at Alpaca; options exits need the engine.
- **Crypto**: a quiet hour. Stops are watched only by the engine, but the swap takes a minute or two.
- Note the news source count on Admin → System.

**Steps** (stock shown; for crypto use `cryptomarketbot-*` and `crypto-engine`):

1. Stop the old engine and its scraper, and check that it is gone. While it runs, the new engine can't start anyway: the port is taken.

   ```powershell
   docker stop stockmarketbot-engine stockmarketbot-scraper
   docker ps --filter name=stockmarketbot              # nothing listed
   ```

2. Start the new engine and the shared scraper (once it runs, the second bot only needs its engine). Crypto mounts the **existing** wallet volume; check it first.

   ```powershell
   docker volume inspect cryptomarketbot_kraken-paper  # crypto only
   docker compose up -d stock-engine scraper
   ```

3. Verify:
   - `/healthz` and `/readyz` (§5.3).
   - `docker compose logs -f stock-engine` shows `engine lease acquired`. A clean stop releases the old lease; otherwise it lapses within 30 s.
   - **Crypto**: reconciliation is clean (Admin → System: *Books vs wallet: match*), and the mount check in §6 names `cryptomarketbot_kraken-paper`. **Stock**: order sync is clean and the positions match Alpaca.
   - The news source count is about the pre-swap count.
   - The dashboard shows the engine *Running* and the stream connects. No dashboard change is needed: same port, same proxy, same database.
4. Watch it for an hour, then for the rest of the day: memory, errors, triggers, AI calls.

**Afterwards:** remove the old scraper containers (`docker rm stockmarketbot-scraper cryptomarketbot-scraper`, done on 2026-10-26). Keep the old engine containers stopped, not removed, for 14 days (until 2026-11-09). They stay stopped across reboots.

Don't run `docker compose -p <old project> stop|start` from the marketbots folder: compose would load this folder's `compose.yml` under the old project name and can miss the old `engine` service. Use the container names as above, or run compose from the old repo's folder.

### Rollback

```powershell
docker compose stop stock-engine          # in the marketbots folder
docker start stockmarketbot-engine
```

For crypto: `docker compose stop crypto-engine`, then `docker start cryptomarketbot-engine`.

- Both use the same wallet volume. They no longer use the same database: the old containers still point at the old Atlas clusters, which stopped at the database move (below). Don't roll back to them since then.
- `docker start` brings the old container back with its original image and settings. The old engines were created without `SCRAPER_URL`, so they don't need the removed old scrapers.
- Use `docker start`, not `docker compose up` in the old folder: that would rebuild and recreate the old container from the old repo.
- Dashboards: §8.3.

### Cleanup after 14 days (with owner approval)

```powershell
docker rm stockmarketbot-engine cryptomarketbot-engine
docker network rm stockmarketbot_default cryptomarketbot_default
docker image rm stockmarketbot-engine:latest stockmarketbot-scraper:latest cryptomarketbot-engine:latest cryptomarketbot-scraper:latest
```

**Never** remove `cryptomarketbot_kraken-paper`: it is still the live wallet.

### The database move (2026-10-28)

Until 2026-10-28 each bot had its own Atlas cluster: `cryptomarketbot` on the `cryptomarketbot` cluster, `stockmarketbot_v2` on the `stockmarketbot` cluster. Both moved to the one `marketbots` cluster, as databases `cryptomarketbot` and `stockmarketbot` (the stock one dropped its `_v2`).

- Per bot, with the engine stopped: `mongodump | mongorestore` (`mongo:8.0` image, `--nsFrom`/`--nsTo` for the rename), then a check that every collection's count, indexes and documents match. Only then did `.env.<bot>` switch, and the engine was recreated on the same image.
- The crypto engine must never boot against an empty or partial `cryptomarketbot`: a missing `accounts` document means fresh books, and the wallet is reset to match (§6).
The env files' rollback comments for this move were replaced at the move to Azure (below). What is left, with owner approval: delete the two old clusters in Atlas, together with the `marketbots` one.

### The move to Azure DocumentDB (2026-10-30)

On 2026-10-30 the three databases (`cryptomarketbot`, `stockmarketbot`, `serverstats`) moved from the Atlas `marketbots` cluster (the free tier, 512 MB, about 80 MB used) to an Azure DocumentDB free-tier cluster (32 GB), under the same names. No code changed: a probe against the new cluster passed every index both bots and the host agent create (TTL, partial, the unique partial one on open positions), duplicate-key code 11000 (the lease, the bus, the wire), transactions (Better Auth), pipeline updates, `$dateTrunc` and writes with `retryWrites` on.

- With both engines stopped (95 s): `mongodump` from Atlas into `backups\mongo-atlas-2026-10-30\` (`mongo:8.0` image), the Azure collections emptied, `mongorestore --noIndexRestore` into them, then a check that every collection's documents (each one compared) and indexes match. Only then did the env files switch and the engines restart. The host agent was restarted after them; the samples it wrote to Atlas meanwhile were copied over.
- **Restoring into the free tier:** `mongorestore`'s parallel index builds exhausted its connections (`TooManyLogicalSessions: The worker node connections have exceeded the limit`), and the aborted builds left index objects behind that made later builds fail (`NamespaceExists: relation "documents_rum_index_…" already exists`) until retried. So the collections and indexes were created once, one index at a time with retries, and the move only refilled documents: `--noIndexRestore`, `--numParallelCollections=1`, `--numInsertionWorkersPerCollection=1`.
- `.env` keeps the Atlas `MONGODB_URI` as a comment under the live one until the cleanup (the three env files of the time became the one `.env` later that day, §3); the originals are in `backups\mongo-atlas-2026-10-30\env\`.

**Rollback** (only soon after the move: anything written since is only on Azure, and crypto's books would no longer match the wallet): swap the commented `MONGODB_URI` in `.env` with the live one, `docker compose up -d --no-deps --force-recreate crypto-engine stock-engine`, restart the host agent (§11.3), and set both Vercel projects' `MONGODB_URI` back.

**Cleanup after 14 days** (with owner approval, from 2026-11-13): delete the commented line from `.env`, delete the Atlas clusters, and delete `backups\mongo-atlas-2026-10-30\`.

### The move to the server's own MongoDB (2026-11-07)

On 2026-11-07 (the night of 11-07 to 11-08 UTC) both bots' databases moved from the Azure DocumentDB free tier, whose capped CPU kept refusing queries (§1), to the stack's own `mongo` (§6.6), and the dashboards moved from Vercel into the stack (§8), all at once ([plans/LOCAL-MONGO.md](plans/LOCAL-MONGO.md)). The owner pointed the domains at the server first; Caddy's admin API moved to 127.0.0.2 and the dashboard sites went in as soon as the names resolved here.

- `mongo` was started on the new `marketbots_mongo-data` volume and set up by `init.js`. With no agent episode running, both engines were stopped at 07:59 UTC on 11-08 and the wallet backed up (`kraken-paper-20261108T075858Z.tgz`).
- `mongodump` from Azure, one database and one collection at a time, into `backups\mongo-azure-2026-11-07\` (crypto 53 MB in 415 s, stock 68 MB in 332 s on the capped cluster; stock's first try timed out connecting). That folder is also the copy of Azure as it was left.
- `mongorestore` as root with `--noIndexRestore --noOptionsRestore`: DocumentDB marks every collection `statsEnabled`, an option MongoDB refuses. Then the restored databases were dumped again and compared with Azure's document by document: all 155,259 documents in 61 collections matched, crypto's `accounts` document included.
- The engines were recreated on `mongo` at 08:13 UTC (same images, new `MONGODB_URI` and the `db` network), about 14½ minutes after they stopped: both ready in about 10 s, no `paper workspace reset`, no warnings. The dashboards started beside them. They had been down since the DNS change.
- The engines rebuilt their `INDEXES` at start; the 26 indexes Azure still had on collections that code no longer writes (the old cycles, research, reports, seed runs, shadow book, backtests and core reviews) were recreated from the dump's metadata, so all 185 of Azure's indexes exist here.
- Afterwards the engine sites stopped passing on the signed API and `/host/*` (§2): only the old Vercel dashboards used them.

**Rollback**, only soon after the move (anything written since is only here, and crypto's books would no longer match the wallet): stop the engines and dashboards, restore the latest `backups\mongo\` archive's two databases into Azure one collection at a time, point the engines' `MONGODB_URI` in `compose.yml` back at `.env`'s, and give the domains back to the Vercel projects. Azure being capped, this is for a broken move, not a slow one.

**Cleanup**, with the owner's OK, once the move is verified: delete the two dashboard projects on Vercel (§8.5), the Azure cluster with its `marketbots-metrics` service principal, the `AZURE_*` lines in `.env`, and its Azure `MONGODB_URI` (local dev then uses `mongo-dev`, §3.5). Keep `backups\mongo-azure-2026-11-07\` until the local backups have a few weeks.

---

## 8. The web apps

The two dashboards run in the stack, as `crypto-web` and `stock-web` (variables: §3.4), behind Caddy (§2). The landing page stays on Vercel (§8.5). Until 2026-11-07 the dashboards were the Vercel projects `cryptomarketbot` and `stockmarketbot`.

### 8.1 The image

`docker/web/Dockerfile`, one file for both, chosen by the build arguments `APP` (`crypto-web`, `stock-web`) and `CORE` (`crypto-core`, `stock-core`) that compose passes:

- **Build:** `pnpm fetch` from the lockfile (cached), then the app and the packages it uses (`packages/config`, `core`, the bot's core, `ui`, `web-kit`), an offline install filtered to `@mb/<app>...`, and `next build` with `output: "standalone"` (`next.config.ts`). Nothing reads the database or a secret at build time: every page awaits `connection()`. `NEXT_PUBLIC_DISPLAY_TIMEZONE` is a build argument (§3.4).
- **Runtime:** the engines' pinned `node:22-bookworm-slim`, tini, user `node`: the standalone server (`apps/<app>/server.js`, with the workspace packages bundled into it), `.next/static` and `public`. Healthcheck: `/robots.txt`, which needs neither the database nor the engine. compose adds a read-only root, no capabilities, tmpfs for `/tmp` and Next's cache (the candles route's Kraken calls), 512 MB, and the networks `web` (the internet: useSend, Discord, Kraken's candles; not the scraper or search) and `db`.
- **Only what it copies counts.** A commit that changes none of those files leaves every layer cached and the image identical, so compose keeps that dashboard's container running: a stock-only change never restarts `crypto-web`, and commits to the engines or the docs restart neither. The lockfile and the root manifests are in both images, so a dependency change rebuilds both. A new shared package a dashboard imports must also go into the Dockerfile's `COPY` lines (and `transpilePackages`, [AGENTS.md](../AGENTS.md)). The dashboards' tests stay out of the build context (`.dockerignore`).

### 8.2 Deploys

Every new commit on `main` in the server's working tree deploys the dashboards:

1. The repo's `post-commit` hook (`.githooks/`; `post-merge` too, so a `git pull` that moves `main` counts) starts the on-demand task `\marketbots\Web deploy` and returns at once: a commit never waits for a build. Not on other branches, and not for each commit a rebase replays.
2. The task runs `docker/web/autodeploy.mjs` on the server's Node, without a window, one run at a time (a run asked for meanwhile waits its turn). It reads `main`, fetches that commit from this repo into a clean clone beside it (`..\marketbots-deploy`; never the working tree, which may hold work in progress), and runs `docker compose up -d --build --no-deps <app>` there for `crypto-web`, then `stock-web`, with the live `.env`.
3. An app whose image changed is swapped in a few seconds (Caddy answers 502 meanwhile); one whose image didn't change keeps running (§8.1). A failed build leaves the running container as it was.
4. Its log: `logs\autodeploy\<UTC date>.log` in the repo (`deploying`, then `deployed`, `unchanged` or `deploy failed` per app), and the last deployed commit in `logs\autodeploy\state.json`. A failure also goes to the bot's Discord channel (as *<Bot> deploy*). The next commit on `main`, or running the task again, retries.

Nothing polls: the hooks are the only trigger. A push to GitHub deploys only the landing page (§8.5), and a commit made elsewhere deploys here once it is pulled. The engines never deploy this way: by name, between agent episodes (§5.1).

**Install** once, from an administrator PowerShell, as the account that signs in on the server: `.\docker\web\install-autodeploy.ps1`. It registers the task (S4U, so no window; Docker Desktop itself runs only after sign-in) and sets `git config core.hooksPath .githooks` in this clone. Check: `git config core.hooksPath` says `.githooks`, and `Get-ScheduledTask -TaskPath '\marketbots\' -TaskName 'Web deploy' | Get-ScheduledTaskInfo` shows the last run and its result (0).

**Pause:** `Disable-ScheduledTask -TaskPath '\marketbots\' -TaskName 'Web deploy'` (the hooks then only say they couldn't start it); `Enable-ScheduledTask` resumes.

**By hand:**

```powershell
Start-ScheduledTask -TaskPath '\marketbots\' -TaskName 'Web deploy'     # deploys main, unless it is deployed already
node docker\web\autodeploy.mjs                                          # the same, in this window, with its log
node docker\web\autodeploy.mjs --force                                  # rebuild main's though it is deployed (after changing NEXT_PUBLIC_DISPLAY_TIMEZONE, or after a preview build, §8.4)
docker compose up -d --no-build crypto-web                               # recreate on the current image, after changing one of its variables in .env (§3.4)
```

Don't `docker compose up -d --build crypto-web` from the working tree: that deploys uncommitted work.

### 8.3 Bad deploys

- **Revert the commit** (`git revert <sha>`): the revert is a new commit on `main`, so it deploys, and the cache usually makes it quick.
- **An instant way back**, for a risky change: tag the running image before the commit, `docker tag marketbots-crypto-web:latest marketbots-crypto-web:prev`. To go back: `docker tag marketbots-crypto-web:prev marketbots-crypto-web:latest`, then `docker compose up -d --no-build crypto-web`. The next deploy builds `main`'s again.
- **The logs:** `docker compose logs --since 1h crypto-web`. Unhandled server errors also go to the bot's Discord channel (*Server error on …*).

### 8.4 Previews

What Vercel's preview deployments were: `compose.smoke.yml` boots the dashboard images against the smoke engines, on http://127.0.0.1:13101 and http://127.0.0.1:13102 (§6.3); or `pnpm dev:<bot>-web` runs one against `mongo-dev` (§3.5).

Building the images for the smoke file (`docker compose build crypto-web`) puts the working tree's build under the `latest` tag the live containers were started from. The running containers keep their own image, but a `docker compose up -d --no-build` would start the preview. Afterwards, put `main`'s back: `node docker\web\autodeploy.mjs --force`.

### 8.5 The landing page (Vercel)

One Vercel project still builds from `colinfran/marketbots`, on the Hobby plan of the `colinfran` team: `marketbots`, Root Directory `apps/landing`, at marketbots.vercel.app. It has no database and no secrets.

- **Deploys** on every push to `main` that changes `apps/landing` or a workspace package it depends on (Vercel reads the pnpm workspace; any other commit shows *Skipped - Not affected*).
- **Settings** (*Settings → Build and Deployment*): Root Directory `apps/landing`; *Include files outside the root directory in the Build Step* on; *Skip deployments when there are no changes to the root directory or its dependencies* on; Node.js 24.x; Next.js defaults. *Settings → Git*: `colinfran/marketbots`, production branch `main`.
- **Bad deploys:** Vercel's instant rollback (*Deployments* → a previous deployment → *Instant Rollback*).
- **Embeds:** `/embed/topology` serves the homepage's "How they work" animation alone, on a transparent page (`noindex`), for the owner's blog post on colinfran.com to frame. Its parent page sets its theme (`?theme=dark|light`, then `marketbots:theme` messages) and it posts its height back (`marketbots:height`) so the frame fits; `components/embed-frame.tsx` has the protocol. `next.config.ts` sends `X-Frame-Options: DENY` everywhere else, and on `/embed/` a `frame-ancestors` that allows only colinfran.com and localhost (its dev server). The homepage's header and footer live in `app/(site)/layout.tsx`, so the embeds get the bare root layout.
- **Deployment storage:** each kept deployment holds a copy of its server code (*Functions Storage*), capped at 10 GB for the team on the Hobby plan. With the shortest retention (*Team Settings → Security & Privacy → Deployment Retention Policy*), Vercel keeps each project's last 3 production deployments. To clean up by hand: `npx vercel list marketbots`, then `npx vercel rm <deployment id> ... --safe --yes` (`--safe` skips anything on a domain).

The dashboards' old projects, `cryptomarketbot` and `stockmarketbot`, gave their domains to the server on 2026-11-07. The owner deletes them once the move is verified, and Vercel's copies of the dashboards' secrets with them. Keep the Vercel account, the domains (Vercel hosts their DNS, §2) and Vercel's GitHub app (the landing project builds through it).

### 8.6 Abuse: the access log, the ban list and the rate limit

The dashboards are public (paper money, read-only for everyone but the owner), so anything can hit them. Scanners began probing both for Next.js exploits within hours of the move here: the `Server Reference ID did not match` errors in the dashboards' logs were React2Shell probes (a `Next-Action` header on any page), which a patched Next refuses; since 2026-11-12 Caddy refuses them before Next sees them, and the dashboards ban an address on its first probe (below). What is reachable from the internet: the dashboards' pages and public API routes (`/api/candles`, `/api/status`, `/api/days`, `/api/trades`, `/api/stream-token`, sign-in), and the engines' stream and health checks (§2). The owner-only routes need the owner's session, and the engines' signed API, the host agent and every database have no public address at all.

Four layers, from 2026-11-08 (the server-action rule and the bans on scanner probes from 2026-11-12):

**The access log.** Caddy logs every request to the four marketbots sites (not the `www.` redirects) to `C:\Caddy\logs\marketbots.log`: JSON, one line per request, with the visitor's address (`request.client_ip`), the host, URI, status and user agent. It rolls at 20 MiB and keeps 30 days (at most 20 old files). Caddy redacts cookies and `Authorization` headers by itself; the `(marketbots)` snippet also redacts the `token` of sign-in links. The busiest addresses of the last hour:

```powershell
$since = [DateTimeOffset]::UtcNow.AddHours(-1).ToUnixTimeSeconds()
Get-Content C:\Caddy\logs\marketbots.log | ConvertFrom-Json | Where-Object ts -gt $since | Group-Object { $_.request.client_ip } | Sort-Object Count -Descending | Select-Object -First 10 Count, Name
Select-String -Path C:\Caddy\logs\marketbots.log -SimpleMatch '"client_ip":"203.0.113.7"' | Select-Object -Last 20   # what one address did
```

Requests from this machine to the public names come back through the router, from the home connection's public address, so the owner's own browsing at home and any test run here show up under that address.

**The ban list.** `C:\Caddy\marketbots-banned.caddy` lists the addresses Caddy drops on all four sites before anything else runs: the connection closes without an answer. Add one `client_ip` line per address or CIDR range with a comment (when, why), then reload Caddy (§2); taking a line out and reloading lifts the ban. The placeholder 192.0.2.1, a documentation address, keeps the list valid while nobody is banned. `abort` runs before `respond` and `reverse_proxy` in Caddy's directive order, but after `handle`: that's why the engine sites have no `handle` blocks. Tested on 2026-11-08 by banning 127.0.0.1 for a few seconds: `curl.exe --resolve cryptomarketbot.app:443:127.0.0.1 https://cryptomarketbot.app/` got an empty reply. (`client_ip` is the connection's address. If a CDN ever sits in front, Caddy's `trusted_proxies` makes it the visitor's.)

**Server-action probes.** The dashboards have no server actions, so a request with a `Next-Action` header can only be a scanner probing Next's server-action decoder (React2Shell, in 2025, reached it even in apps without actions). The Caddyfile's `(webapp)` snippet answers it `404` itself, before Next reads a byte of it, next to its rules for WebSocket upgrades and `/_next/image`. **If a dashboard ever gets a server action, take that rule out first**, or every use of the action gets a 404. Tested on 2026-11-12: `curl.exe --resolve cryptomarketbot.app:443:127.0.0.1 -X POST -H "Next-Action: x" https://cryptomarketbot.app/` got Caddy's 404 (`Server: Caddy`, no `X-Powered-By`). The Caddyfile before the change: `C:\Caddy\Caddyfile.bak-2026-11-12`.

**The rate limit.** Each dashboard's `proxy.ts` runs `@mb/web-kit/rate-limit` on every request but build assets and static files (`/_next/static`, the icons, `robots.txt`, which is also the healthcheck):

- Each visitor, keyed by the address Caddy puts in `X-Forwarded-For` (an IPv6 address by its /64), has a bucket of 180 points that refills at 3 a second. A request costs 1. An empty bucket answers `429 Too Many Requests` with `Retry-After`.
- A link prefetch costs 0.2. Next's router prefetches every link in view, so one page view makes up to ~120 prefetches, and Next answers each with only the route's shell (~230 bytes against 200-400 KB for the page). Measured in a real browser on 2026-11-08: the heaviest page view costs ~25 points, and clicking a link every 2 s ~70 a minute, so two or three readers behind one address stay well under the limit while a scraper is held to 3 pages a second. Only `RSC: 1` with `Next-Router-Prefetch: 1` counts as a prefetch: either header alone gets the whole page. Next hides those headers from the proxy unless `next.config.ts` sets `skipProxyUrlNormalize` (both dashboards do; it changes nothing else here, since the proxy never rewrites or redirects).
- A visitor refused 100 points' worth within 10 minutes is **banned for good**: every request from it gets `403 Forbidden` until the owner lifts the ban (the owner's choice, 2026-11-08). The bans are kept in the bot's database, `web_bans` (one document per address: when, why, the request that earned it, and how many requests it has been refused since), so they survive deploys and restarts. The proxy loads them before the first requests after a start (waiting 3 s at most), then again every minute on a timer, traffic or not (that's when it picks up unbans and saves the refused-request counts), and saves a new ban at once. Each ban is logged (`docker compose logs crypto-web | Select-String rate-limit` shows `[rate-limit] <address> banned for good: …`) and written to the audit log (actor `rate limit`, action `ban`).
- **A scanner's probe is banned on its first request** (the owner's choice, 2026-11-12): a path no browser asks a dashboard for gets `404`, and its address the same permanent ban, with the reason `scanner probe: …` and the path. The paths (`SCANNER_PATHS` in `@mb/web-kit/rate-limit`, taken from what scanners asked for in the access log): a dot file or folder anywhere but `/.well-known` (`/.env`, `/backend/.env`, `/.git/config`, `/.config/gcloud/…`), server scripts (`.php`, `.asp`, `.aspx`, `.jsp`, `.cgi`), WordPress and phpMyAdmin, cloud credential files (`credentials.json`, `service-account.json`, `firebase-adminsdk.json`, `key.json`, `*-key.pem`) and deployment files (`terraform.tfstate`, `*.tfvars`, `serverless.yml`, `cloudformation.json`, `docker-compose.yml`, SSH keys). A `Next-Action` header counts too, behind Caddy's rule above. Left out on purpose, because a browser can ask for them: source maps (`*.js.map`, DevTools), `/sw.js`, `/.well-known/…` (Chrome's DevTools asks for `/.well-known/appspecific/com.chrome.devtools.json`), and every other 404. An address the owner's session has exempted gets the 404 without a ban. **Never request one of these paths from this machine through the public names**: that bans the home address, the owner's own (a request with the owner's session cookie lifts it; without one, so does Unban from another network).
- **Admin → System → Banned addresses** lists them, newest first, with an **Unban** button: it removes the ban and writes an `unban` audit entry, and the proxy lets the address back in within a minute. The audit log keeps the history of every ban and unban.
- The owner's session lifts the limit for its address for an hour, and lifts a ban on it for good (audited as an `unban`). It is looked up only once the address is over the limit, at most once a minute per address, so forged cookies can't turn into database load.
- The buckets (the counts that lead to a ban) are the container's memory, one container per dashboard: a deploy or a restart empties them, but not the bans.
- Each dashboard bans on its own (the bots share nothing at runtime). To block an address on both sites, before it reaches either dashboard, add it to Caddy's list.
- Bans are kept by the address itself, not a hash like sign-ins: a ban list has to be readable. An IPv6 visitor is banned by its /64.

Sign-in has its own, stricter limits per address, kept in MongoDB (Better Auth; §3.4).

What none of this does: limit the engines' stream, which caps itself (10 connections per address, `STREAM_MAX_CLIENTS` in all, 100 by default, shared by everyone, owner included), or stop a flood big enough to fill the home connection. That would take every site on this server offline, and only a proxy in front of it (Cloudflare, for example) could absorb it; it would also hide the home address, which the domains' DNS records publish (§2).

---

## 9. The local model server (`llm`)

`llm` is llama.cpp's server running **Qwen 3.6 35B-A3B at 2-bit**: Unsloth's `UD-Q2_K_XL`, 12.3 GB. It is split across both GPUs and loaded at all times. [LOCAL-AI.md §5.1](plans/LOCAL-AI.md#51-step-0-results-2026-102728) has the measurements behind the choice.

- **Access:** both engines reach it at `LLM_URL=http://llm:8080`, an OpenAI-compatible API, over the `ai` network. It has no host port and no internet.
- **Work:** every AI call: the research memos and decisions of both bots (below), each bot's agent (one episode at a time per bot, a few short steps each: [plans/LOCAL-AI.md §8](plans/LOCAL-AI.md#8-the-agent)), and the article summaries.
- **When it's down:** the engines keep protecting positions (stops and targets run in code), but make no new decisions: research and decisions fail. The summaries stop too, and the source `enrich:summaries` turns degraded on the dashboard.

**The model file:** `llm-model` fetches it, and runs only when you ask (it's in the `setup` profile, so `docker compose up` skips it and no stopped container sits in the stack):
- It downloads the file from Hugging Face, at a pinned commit, into the `marketbots_models` volume.
- It checks the file's SHA-256 and removes a download that fails the check.
- Once checked, the file is kept: running it again only confirms it ("have …").
- Run it on a new server, after a Docker or WSL reset, and after changing the model, before `llm` starts. Without the file, `llm` exits at start.

```powershell
docker compose --profile setup run --rm llm-model           # "have …", or the download and its check
```

To change the model, edit `llm-model`'s `MODEL_URL`, `MODEL_FILE` and `MODEL_SHA256`, and `llm`'s `--model` and `--alias`, in `compose.yml`. Run `llm-model` as above, then `docker compose up -d llm`. A new alias also goes into Admin's model dropdowns (`AI_MODELS` in `packages/ui/src/lib/settings-fields.ts`), as `local/<alias>`. The server's image is pinned by digest.

**How summaries are used:**
- **Which items:** news cluster roots at severity ≥ `wire.summaries.min_severity` (Admin), and never on the trigger path.
- **Which model:** whichever the server serves. Its alias (`qwen3.6-35b-a3b-q2`) is recorded on each summary. Summaries don't think: each request turns thinking off.
- **Where they show:** under the item on the News page.
- **In prompts:** the AI's wire dossier carries the summaries of its 8 best-ranked items. Each is labelled as a machine summary, and the AI is told to cite the item's URL, never the summary.
- **Turning them off:** set `wire.summaries.enabled` to off in Admin.

**Requirements:** both NVIDIA GPUs, the Windows NVIDIA driver, and Docker Desktop's WSL2 backend, which passes the GPUs to containers (Jellyfin already uses the 3070 that way).

```powershell
docker compose up -d llm                                    # needs the model file (llm-model, above)
docker compose ps llm                                       # "healthy" once the model is loaded (~1 min)
docker exec marketbots-llm curl -s localhost:8080/v1/models # the alias: qwen3.6-35b-a3b-q2
docker exec marketbots-llm curl -s localhost:8080/metrics   # tokens and requests so far
nvidia-smi                                                  # ~6.8 GB used on each card
```

**Setup:**
- **The GPUs:** picked by UUID in `CUDA_VISIBLE_DEVICES`, the 2080 SUPER first. Windows and WSL can number the cards differently. After swapping a card, update the UUIDs (`nvidia-smi -L`).
- **Placement:** `--fit on --fit-target 512,1024` places the layers so 512 MB stays free on the 2080 SUPER and 1 GB on the 3070, for the display and a Jellyfin transcode. With this model, nothing needs to go to system RAM.
- **Slots:** four, one per bot and one for news (three until 2026-12-03, when the prediction bot came). They share one 96k-token KV cache (`q8_0`, `--kv-unified`), with flash attention on, so the fourth slot cost no cache memory. llama.cpp gives a request any idle slot; nothing routes per bot.
- **Loading:** `--load-mode none` reads the whole file at load. Memory-mapped experts were paged in slowly on first use.
- **Cold starts:** the first start compiles the CUDA kernels (2–3 minutes) and keeps them in the `llm-cache` volume. Later starts take ~1 minute.

**Caps:**
- **Container:** `mem_limit: 6g` (it holds ~2.5 GB, plus up to 2 GB of prompt cache), `cpus: 6`. llama.cpp's 6 threads spin while they wait, so a 4-CPU cap throttled them: 36–40 tokens/s against 45–46 at 6. Idle, it uses next to no CPU.
- **Prompt cache:** `--cache-ram 2048`. llama.cpp keeps recent prompts in RAM so a new request can reuse their start, 8 GB by default: more than the container's 6 GB. At the default, the container sat at its cap and swapped 3.6 GB (all of the Docker VM's swap), and the whole VM froze for seconds when a request needed it back: other containers stalled too (the system monitor showed gaps), and a request was cancelled. Keep the cache well under the container's cap.
- **GPU:** ~6.8 GB on each card.
- **Power:** the 2080 SUPER is capped at 200 W (§2).

**The agent** (`@mb/agent/client`; the agent's *Model* in Admin, `local/<alias>`, the only kind of model id settings accept): each step of an episode is one streamed chat completion, constrained by a JSON schema, on the bot's slot.
- **Cost:** none. Every call is in `ai_calls` with `cost_usd: 0` and `cost_source: "local"`, with its tokens and time.
- **Thinking:** per priority, `agent.limits.pN.thinking_tokens` in Admin: none for P0 and P1 by default (fast answers to price moves and the owner), 1,024 for P2 and 2,048 for P3. 0 turns it off.
- **The live model feed:** every call's thinking and output stream to the dashboards' live feed (`llm.call`, then `llm.delta` once a second, then `llm.done`), with the server's slots every second while someone is watching (`llm.status`, from `/slots`). The thinking is owner-only unless `agent.public_thinking` is on.
- **Without LLM_URL:** no AI at all. The engine still protects positions, but opens nothing new.

**Research** (`@mb/wire/research/local`, the agent's `research` tool, offered to P2 and P3 episodes only): the model can't browse, so the engine does the browsing for it, for one question:
1. The model reads the request and writes up to 6 web searches (no thinking).
2. They run two at a time, for results from the last week, on the `search` service's free news engines only. The agent's research never uses the metered providers or the paid engine (below); nothing else calls research since the timed cycles were removed.
3. The model picks up to 5 results to read in full, and the scraper fetches them (paywalled sites are refused, as for summaries).
4. The model writes the memo from the results and articles alone, citing their URLs.

A run takes about a minute, and costs nothing (`ai_calls`: `cost_source: "local"`, the searches counted). Its limits:
- **Time:** the tool gets what the episode has left, 45 s to 3 minutes (with less it tells the agent to answer from what it has). The memo gets what the searches and reading leave. It keeps ~40 s for reading and writing (~1,200 tokens), thinks only with the rest (up to 1,024 tokens, which needs ~66 s), and is capped at what the time left can write at 40 tokens/s. A short time gets a shorter memo without thinking, not a timeout.
- **No X.** The memo says so, rather than guessing at sentiment.
- **No paywalled articles.** Their search snippets can still be cited.
- **A search that finds nothing** is reported in the memo, and the agent decides from our feeds. Only an unreachable search service or model fails the research.

**The search service (`search`):** SearXNG, pinned by digest, on the default network (it needs the internet), with no host port. The engines reach it at `SEARCH_URL=http://search:8080`. Its settings are `packages/wire/docker/searxng.yml`: only the four engines research uses, JSON answers, no rate limiter (only the engines call it). `searxng-start.sh` starts it with a random secret key (it keeps no sessions) and the proxy's URL (§3.7).
- **Free engines** answer from our own IP: DuckDuckGo News, Yahoo News and Bing News. Bing News filters by date itself. The other two can't, so SearXNG would skip them on a dated search: they're asked without a date, and only results dated since the research's start date are kept.
- **The paid engine**, Google CSE, blocks our IP ("unusual traffic"), so it goes through the residential proxy (Evomi, US home IPs). The proxy is billed per GB, so the engine is disabled in SearXNG (only a request that names it runs it), and research names it only for a search the free engines found fewer than 3 results for: at most 100 a UTC day per engine (`PAID_SEARCHES_PER_DAY`). It's asked for 8 results, all research reads. Each paid search is logged (`local research: a paid search`).
- **Its cost**, measured through the proxy on 2026-10-29: ~11 KB a search, plus ~8 KB for Google's search token at most once an hour, and ~5 KB to open a new tunnel. Even at the cap on both engines (200 a day) that's under 4 MB a day, ~110 MB a month. Evomi's dashboard shows the real use.
- **Blocks:** SearXNG suspends a blocked engine for 3–30 minutes (`suspended_times`), not the hours or days of its defaults: the proxy's next tunnel leaves from another IP.
- **Not used:** Brave (rate-limited even through the proxy, and its refusal page is 81 KB), DuckDuckGo's web search (CAPTCHAs after two searches through one exit), Mojeek and Startpage (proof-of-work CAPTCHAs, off upstream), Google News and Qwant (access denied), Reuters (401).
- **Check it:** `docker compose ps search`, and `docker logs marketbots-search` for engines that fail.
- **When research runs:** Admin's *Web research* (auto: only when our feeds leave a gap) and *Event research* (*web check*: a quick search before an event decision; stored as `x_verify`).

**Metered providers** (`@mb/wire/research/metered`; keys in `.env`'s SHARED section, §3.7): search APIs with a free monthly allowance. The engines call them directly, not through `search`, in this order, for a search still short of 3 results:

| Provider | Free allowance | A search | Per day, both bots (31-day month) | Per bot |
| --- | --- | --- | --- | --- |
| Tavily | 1,000 credits a calendar month | 1 credit (basic, up to 8 results, dated); ~1.5 s | 32 | 16 |
| Exa | $10 of credit a calendar month | ~$0.007 (`auto`, up to 8 results with highlights, dated); ~1.3 s | $0.32 | $0.16 (~23 searches) |
| Bright Data | 5,000 requests a calendar month (SERP zone `serp_api1`) | 1 request (Google, ~9 results, dated relatively); 10–14 s, sometimes failing | 161 | 80 |

- **Pacing:** each day of a UTC month adds an equal share of the month's allowance (rounded down for whole searches), and a share left unused carries over to later days. Both bots use the same accounts, so each keeps to half the allowance so far by its own spend. Each bot stores that spend in its `search_usage` collection (one document a month), so a restart doesn't reset it.
- **Tavily** also checks Tavily's own count of the account (its usage endpoint, read at most every 5 minutes), which covers both bots and any other use of the key. That count lags by minutes or more (still 0 seven minutes after a search on 2026-10-29), so a new reading never lowers the count below an engine's own. A refusal for lack of credits (432) stops Tavily until the next reading.
- **Exa** is paced in dollars: a search is reserved at $0.007 and settled at the cost Exa reports (`costDollars`).
- **Bright Data** asks Google for the research's window (`tbs=qdr:d/w/m`) through the SERP zone (`BRIGHTDATA_ZONE`, default `serp_api1`; the free MCP zone `mcp_unlocker` isn't on the account). It comes last because it's slow: on 2026-10-29 searches took 10–14 s, and some failed after 2–25 s ("redirect location was rejected"; Bright Data answers those 200, with the reason in `x-brd-error`). Google dates its results relatively ("9 hours ago"), and research turns those into times.
- **Logs:** each search is logged as `local research: a metered search`, with the provider and this bot's spend on it this month.

**The speed guard:** llama.cpp doesn't report where its tensors sit, so the engines judge by speed. A summary written slower than 20 tokens/s pauses summaries for 30 minutes. Normal is 40–50 tokens/s, less per request while other slots run. A model spilled into system RAM writes 15–20.

**Leftovers:** Ollama's `marketbots_ollama-models` volume (~2 GB, `llama3.2:3b`) is no longer used. `marketbots_models` also holds the step-0 candidates beside the model in use. Delete either only on purpose: `docker volume rm` can't be undone.

---

## 10. Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| `Invalid engine environment` for most variables | No `.env` at the repo root, or compose was run from another folder: compose reads `.env` from the project folder (§3.3). |
| `external volume "cryptomarketbot_kraken-paper" not found` | The wallet volume is missing. Don't create an empty one on this server: check `docker volume ls`, then restore a backup (§6.2). |
| `port is already allocated` on `docker compose up` | Another container holds 8787/8788, usually an old engine (`docker ps`). Stop it. Don't move the port: Caddy targets it. |
| `Invalid engine environment` in logs | A required variable is missing or too short (secrets need 32+ characters). Fix it in `.env` (the bot's names have its prefix there), then `docker compose up -d <bot>-engine`. |
| `MongoDB connection failed; retrying` | `mongo` is down or still starting (`docker compose ps mongo`, `docker compose logs mongo`): the engine connects by itself once it answers. `Authentication failed`: the user's password in `.env`'s MONGO section changed without `init.js` being run again (§3.8), or the engine wasn't recreated after it. `getaddrinfo ENOTFOUND mongo`: the engine isn't on the `db` network (`docker compose up -d --no-build <bot>-engine`). |
| `mongo` exits at start: `keyFile` or `permissions` errors | `docker/mongo/start.sh` couldn't write the keyFile to `/run/mongo` (the tmpfs and its `uid=999` in `compose.yml`). |
| `mongo` exits at start on a new Docker Desktop | Its Linux kernel is one MongoDB 8.0 refuses (6.19 through 7.0.13, §6.6): `docker info --format "{{.KernelVersion}}"`. Go back to the previous Docker Desktop. |
| `external volume "marketbots_mongo-data" not found` | The database volume is missing. Don't create an empty one on this server: check `docker volume ls`, then restore a backup (§6.6). |
| `another engine holds the lease; waiting for it to expire` | Another engine is on the same database: an old container (`docker ps`), or a local dev engine without a `_dev` database (§3.5). |
| `Kraken CLI paper wallet unavailable` | Run the §6.1 commands to see the CLI's own error. No orders are placed until it works (retried every minute). |
| Admin → System: *Books vs wallet: mismatch* | Something traded the workspace outside the engine, or a fill was lost. New entries are blocked. The owner view lists the differences; *Reset paper wallet* clears it. |
| Alert *Paper wallet was recreated* | The engine found an empty wallet while the books have history: the volume was lost or a new one was created. Stop `crypto-engine`, check the mount (§6), restore a backup or reset the wallet. |
| Log `paper workspace reset to match a fresh database` | The crypto engine started against a new or empty database (wrong `MONGODB_DB_NAME`? a restore that didn't bring `accounts`, §6.6?) and reset the wallet. Fix the name; the previous wallet state is gone unless you have a backup. |
| Stock: Admin → Alpaca REST *down*, 401s in logs | Wrong or old paper keys (a reset can issue new ones). |
| Stock: `406 connection limit exceeded` on market data | Something else uses the account's one data connection: another script, a notebook, a local engine with the live keys. The engine retries every minute. |
| Stock: `405 symbol limit exceeded` | Lower *Live price subscriptions* in Admin → Settings (the free plan allows 30). |
| Stock: spreads rejected by the broker | Options level below 3: raise it in Alpaca or turn spreads off in Settings. |
| Headless news sources down in Admin | The scraper isn't running or is unhealthy: `docker compose ps scraper`, `docker compose logs scraper`, the health check in §5.3. |
| Header says "No stream" | The dashboard has no `ENGINE_STREAM_URL`: the bot's `<BOT>_ENGINE_STREAM_URL` in `.env`, then `docker compose up -d --no-build <bot>-web`. |
| A dashboard answers `Too many requests` (429) | The rate limit (§8.6): that address used up its bucket, which refills at 3 requests a second. Signing in as the owner lifts the limit for the owner's address. |
| A dashboard answers `This address is blocked` (403) | The rate limit banned that address for good (§8.6). Admin → System → Banned addresses → Unban, or sign in as the owner from that address. |
| A site drops the connection (empty reply) | The address is in Caddy's ban list, `C:\Caddy\marketbots-banned.caddy` (§8.6). |
| Stream stuck on "reconnecting" | Caddy isn't running or lacks the engine's site, `STREAM_ALLOWED_ORIGINS` doesn't include the exact dashboard origin (handshake refused), or the dashboard was started with another `STREAM_TOKEN_SECRET` than the engine (connection closed with 4003: recreate both after changing it in `.env`). |
| "Owner sign-in is not configured" | `BETTER_AUTH_SECRET` (32+ characters) or `OWNER_EMAIL` is missing from the dashboard (`.env`'s `<BOT>_BETTER_AUTH_SECRET`, `OWNER_EMAIL`; then `docker compose up -d --no-build <bot>-web`). |
| Sign-in fails with `Unauthorized` in `docker compose logs <bot>-web` | The dashboard's database user lacks a privilege its code now uses: a new write needs its line in `docker/mongo/init.js` (§3.8), then `init.js` run again. |
| No sign-in email arrives | `USESEND_API_KEY`, `USESEND_BASE_URL` or `USESEND_FROM_EMAIL` is missing or wrong, or the sender domain isn't verified in useSend (`docker compose logs <bot>-web` shows the error). Only `OWNER_EMAIL` is ever emailed. |
| A dashboard answers 502 | Its container is down, restarting or being swapped by a deploy: `docker compose ps`, `docker compose logs --since 1h <bot>-web`. A few seconds during a deploy are normal. |
| *Server error on …* alerts in Discord | An unhandled error in the dashboard's server, now from its container: `docker compose logs --since 1h <bot>-web` has the stack. *The database is unreachable* on the page: `mongo` is down (`docker compose ps mongo`). |
| A commit didn't deploy the dashboards | `logs\autodeploy\<UTC date>.log` has no `deploying` line: the hooks aren't on (`git config core.hooksPath` must say `.githooks`), the commit wasn't on `main`, or the task is disabled or missing (`Get-ScheduledTask -TaskPath '\marketbots\'`; install: §8.2). `deploy failed`: the build's output is in the log and in Discord; the running version stays up. |
| The deploy log says `unchanged` for an app a commit changed | The change is outside what its image copies (§8.1): a package the dashboard imports but the Dockerfile doesn't `COPY`. Add it there. |
| The landing page's Vercel deploy is blocked for storage, or *Functions Storage* is near 10 GB | Too many kept deployments (§8.5). |
| The landing page's Vercel build can't resolve `@mb/...` | *Include files outside the root directory* is off (§8.5). |
| `llm` won't start: `could not select device driver "nvidia"` | Docker can't see the GPUs: update the NVIDIA driver and Docker Desktop, and check the WSL2 backend is on. |
| `llm` exits at start with `cudaMalloc failed: out of memory` | Something else holds GPU memory (a game, a second model server, a big transcode). Free it, then `docker compose up -d llm`. |
| `llm` exits at start: the model file can't be opened | The file isn't in the `marketbots_models` volume (a new server, a Docker or WSL reset, a new model). Fetch it with `docker compose --profile setup run --rm llm-model`, then `docker compose up -d llm`. |
| `llm-model` ends with `SHA-256 mismatch` | The download is corrupt or the pinned file changed. It was removed; run `llm-model` again to download it again. |
| *enrich:summaries* degraded: `… wrote 12.3 tokens/s (floor 20): paused for 30 min` | The model ran slowly: spilled into system RAM, or the GPUs are busy with something else. Summaries resume by themselves after 30 minutes; check `nvidia-smi`. |
| *enrich:summaries* degraded: `GET /v1/models failed (503)` | The server is still loading the model (~1 minute after a start). |
| `initdb: CRYPTO_HISTORY_PASSWORD is not set` on the first start of `history` | `HISTORY_CRYPTO_PASSWORD` (or the stock one) is missing from `.env` (§3.6). |
| Admin → System: *History store: unreachable*, log `history store unavailable; retrying in a minute` | `docker compose ps history`: not running, or still starting. A `password authentication failed` means the bot's `HISTORY_<BOT>_PASSWORD` in `.env` doesn't match the role's password (§3.6). The engine keeps trading and retries every minute. |
| *History store* shows bars *dropped* | It was down long enough for an engine's 50,000-bar buffer to fill. The backfills can fetch those minutes again. |
| `history-backup` logs `backup of … failed (no news archive yet?)` | Normal until the engine has migrated its database; otherwise check `docker compose logs history`. |

---

## 11. The host agent (Admin → Server)

Admin → Server, the same in both dashboards, shows the Windows machine itself: the CPU (load per thread, package temperature, clock, power), both GPUs, memory, the motherboard fans, the volumes and disk rates, the outlet's power and the electricity it measured, with 30 days of history. It also runs the motherboard fans. It replaces the Jellyfin System Monitor (`C:\JellyfinDocker\apps\SystemMonitor`), removed with Jellyfin; its history was imported (§11.6).

The containers can't read any of this (they see the Docker VM), so it runs on Windows:

| What | Where | Started by |
| --- | --- | --- |
| LibreHardwareMonitor 0.9.6 | `apps\host-agent\data\LibreHardwareMonitor`. Its sensor server listens on 127.0.0.1:8086 behind a generated password (`data\lhm.json`); firewall rule `marketbots-host-sensors-block` blocks the port from the network | `\marketbots\Host sensors` at sign-in, elevated (its PawnIO driver reads and sets the board) |
| The host agent | `apps\host-agent\dist\main.js` on the server's own Node, with `.env` | `\marketbots\Host agent` at startup, no window; restarted if it exits |
| The fan watchdog | `dist\fan-watchdog.js`, a detached process the agent starts | the agent, when `FAN_CONTROL=on` |

Every reading (2 s by default) the agent reads Windows, `nvidia-smi` and LibreHardwareMonitor; the VeSync outlet once a minute. It keeps everything on the server, one copy for both dashboards:

- The latest reading, in memory. The page polls it every 2 seconds and shows a reading older than 15 seconds as offline, never as current.
- The chart samples, in `data\host.sqlite`: every reading, kept a little over an hour, and minute averages with the energy measured in each minute, kept 30 days. Expired rows are deleted once a minute. The recorded energy totals (today, 24 hours, 7 and 30 days) are summed from the outlet's minute samples.
- The owner's commands (fan setting, agent settings, outlet discovery, from either dashboard), in the same file with their outcomes, kept 30 days. The request is audited in the sending bot's audit log.

Its API serves them: 127.0.0.1:`HOST_API_PORT` (8789). Only the dashboards' servers call it, at `http://host.docker.internal:8789` (Docker Desktop forwards that to the host's loopback, §3.4), with `HOST_API_SECRET`, and only while Admin → Server is open. Caddy also publishes it at `/host` on both engine domains (§2), which only the old Vercel dashboards used: `GET /status`, `GET /history?range=`, `POST /commands`, `GET /commands/<id>`. Nothing about the machine goes to the bots' database, and the engines don't know the agent exists.

### 11.1 Its variables

The agent reads the repo's `.env` (§3), started with `node --env-file`: the SHARED section's `HOST_API_SECRET` and the HOST section, under their own names. It ignores the bots' variables in the file. Nothing in the HOST section goes to a container.

| Variable | What |
| --- | --- |
| `HOST_API_SECRET` | SHARED, 32+ characters: the dashboards send it with every call (compose gives both the same value, §3.4). Empty: the API is off; the agent still reads and runs the fans |
| `HOST_API_PORT` | Optional: the API's port on 127.0.0.1 (default 8789; the dashboards' `HOST_API_URL` in `compose.yml` points at it) |
| `FAN_CONTROL` | `on`: the agent sets the motherboard fans. `off` (default): it only reads them (§11.4) |
| `VESYNC_USERNAME`, `VESYNC_PASSWORD` | A VeSync account that sees the outlet: a separate one the home or outlet is shared with (accept the share in the VeSync app, signed in as it). Without them, no power or energy readings (the recorded history still shows) |
| `VESYNC_TIMEZONE`, `VESYNC_COUNTRY_CODE`, `VESYNC_REFRESH_MS` | Optional: the account's time zone (default the server's) and country (`US`), and how often the outlet is read (60000 ms) |
| `HOST_DATA_DIR`, `LHM_CONNECTION_FILE` | Optional: where the agent keeps its files (`apps\host-agent\data`: settings, `host.sqlite`, logs) and LibreHardwareMonitor's login (`<data>\lhm.json`) |

The agent's own settings (the reading interval, the electricity price and currency, the outlet) aren't in the file: they change in Admin → Server → Settings and are kept in `data\settings.json`. After editing its variables in `.env`, restart the agent (§11.3).

### 11.2 First install

```powershell
notepad .env                                             # HOST_API_SECRET (SHARED), the HOST section: the VeSync login (.env exists from §2)
pnpm install
pnpm --filter @mb/host-agent build
.\apps\host-agent\scripts\install-sensors.ps1            # administrator PowerShell
.\apps\host-agent\scripts\install-tasks.ps1              # administrator PowerShell, as the account that signs in
Start-ScheduledTask -TaskPath '\marketbots\' -TaskName 'Host sensors'   # approve the PawnIO driver prompt the first time
Start-ScheduledTask -TaskPath '\marketbots\' -TaskName 'Host agent'
Get-Content apps\host-agent\data\logs\agent.log -Tail 20
```

The sensors run only after sign-in (LibreHardwareMonitor is a desktop app); before that the agent reports without the motherboard sensors, and the BIOS runs the fans.

### 11.3 Deploy, restart, logs

```powershell
pnpm --filter @mb/host-agent build
Stop-ScheduledTask -TaskPath '\marketbots\' -TaskName 'Host agent'     # the watchdog hands the fans to the BIOS
Start-ScheduledTask -TaskPath '\marketbots\' -TaskName 'Host agent'    # the saved fan setting is back within seconds
Get-Content apps\host-agent\data\logs\agent.log -Tail 50 -Wait          # JSON lines; rolls over to agent.log.1 at 10 MB
Get-ScheduledTask -TaskPath '\marketbots\' | Get-ScheduledTaskInfo      # last run and result of both tasks
```

Any time is fine: the engines don't depend on it. The page itself deploys with the dashboards (a commit to `main`, §8.2).

The task's command line names the env file. Tasks registered before the move to one `.env` (2026-10-30) start the agent with `.env.host`: run `install-tasks.ps1` again once (administrator PowerShell, as the account that signs in), then restart the agent as above.

### 11.4 Fans

One setting for every motherboard CPU/case fan with RPM feedback (never the GPUs' own fans, never a header named like a pump):

- **Automatic cooling**: follows the CPU package temperature: 30 °C → 40%, 45 → 50%, 60 → 65%, 75 → 85%, 85 → 100%, interpolated.
- **Manual speed**: one speed, 40–100%.
- **BIOS control**: the motherboard's own curve.

In every mode but BIOS, every fan runs at 100% at 85 °C, without a CPU temperature, or when a controlled fan stops reporting RPM. Speeds go up at once and come down at most 5 points every 2 seconds. Before each write the agent tells the watchdog which headers it holds. If the agent exits or stops heartbeating for 8 seconds, the watchdog hands them back to the BIOS, retrying every second. The setting and its headers are saved in `data\fan-settings.json` and reapplied when the agent starts; with no saved setting, the BIOS keeps control.

- **Never run two fan controllers.** `FAN_CONTROL=on` only when nothing else sets the fans: not the old System Monitor, not a vendor utility, not LibreHardwareMonitor's own fan controls.
- This is best effort, not a replacement for the BIOS's thermal protection: keep a sane BIOS curve. Nothing in software helps while Windows or LibreHardwareMonitor is down.
- A pump on a header with a generic name can't be told from a fan: don't enable fan control with one.

### 11.5 Switching over from the Jellyfin System Monitor (once)

Its Windows agent held fans #1, #2 and #5 at manual 100%. On 2026-10-30 its agent was stopped (its watchdog handed the fans to the BIOS) and `data\fan-settings.json` was seeded with that setting; the agent's fan control was checked on the board (taking the fans to 100%, and handing them back when killed). What is left, from an administrator PowerShell at the repo root:

```powershell
Disable-ScheduledTask -TaskName JellyfinSystemMonitor
Disable-ScheduledTask -TaskName JellyfinSystemMonitorSensors
Stop-ScheduledTask -TaskName JellyfinSystemMonitorSensors
Get-Process LibreHardwareMonitor -ErrorAction SilentlyContinue | Stop-Process     # the old one; the BIOS keeps the fans
.\apps\host-agent\scripts\install-sensors.ps1
.\apps\host-agent\scripts\install-tasks.ps1
Start-ScheduledTask -TaskPath '\marketbots\' -TaskName 'Host sensors'           # approve the PawnIO prompt
Start-ScheduledTask -TaskPath '\marketbots\' -TaskName 'Host agent'             # restores manual 100% within seconds
```

Then check Admin → Server: the fans at 100% under *Motherboard fans*, and *Manual speed* under *Cooling*.

### 11.6 The imported history

The old monitor's data folder was copied out of its Docker volume (`jellyfin-system-monitor-data`) into `backups\jellyfin-system-monitor\` on 2026-10-30: `history.sqlite` (2-second readings from 2026-10-17) and `settings.json` (the price, currency and outlet, which became the agent's settings). It was imported as minute samples (then into `serverstats`; the import now writes `data\host.sqlite`, §11.8):

```powershell
cd apps\host-agent
node --env-file=..\..\.env dist\import-history.js ..\..\backups\jellyfin-system-monitor
```

The import matches the old monitor's own energy totals to the watt-hour. Running it again only fills minutes that are missing; `--replace` rewrites an earlier import's minutes. The imported minutes leave the charts as they turn 30 days old, by 2026-11-29; after that the backup can be deleted.

### 11.7 Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| *The host agent has never reported* | The `Host agent` task isn't running (`Get-ScheduledTask -TaskPath '\marketbots\' \| Get-ScheduledTaskInfo`, then the log, §11.3; a bad `.env` stops it at start: the task's last result is 1), or the dashboard can't reach its API: the log says *API off* (`HOST_API_SECRET` empty) or *API not started*; the dashboard was started with another `HOST_API_SECRET` (recreate it after a change, §3.4). From the dashboard's container, `docker compose exec crypto-web node -e "fetch('http://host.docker.internal:8789/status').then(r=>console.log(r.status))"` prints 401 when the agent is up (no secret sent). |
| *Offline* with a time | The agent stopped, or stopped being reachable, after that reading. The history stays. |
| *Motherboard sensors: LibreHardwareMonitor is not responding* | The `Host sensors` task isn't running, or the PawnIO prompt wasn't approved: run `start-sensors.ps1` by hand. |
| No CPU temperature, every fan at 100% | *Cooling protection*: LibreHardwareMonitor has no `CPU Package` temperature (sensors still loading, or the driver isn't approved). |
| *Fan control is off on the server* | `FAN_CONTROL=off` in `.env` (§11.4). |
| *The fan watchdog stopped* | Fan control is off until the agent restarts (§11.3). |
| *VeSync login failed*, *Several outlets found* | Check the account and region in `.env`; pick the outlet in Settings after *Discover*. |
| *VeSync lists no devices on this account* | The account logs in but sees no outlet: accept the home (or outlet) share in the VeSync app, signed in as that account. |
| VeSync: `login temporary auth code expired` | Since 2026-10-26 VeSync completes logins only for its own app's ID, which the agent sends (`VESYNC_APP_ID` in `vesync.ts`); if VeSync changes it again, update it there. |

### 11.8 Off the database (2026-10-31)

Until 2026-10-31 the agent wrote every reading into a database on the bots' cluster, `serverstats`: its status every 2 seconds, the samples, and a command queue it checked every second, whether or not anyone looked. That was a steady share of the load that capped the free tier's CPU (§1), so the readings moved to the server and the dashboards fetch them on demand. The move:

1. `HOST_API_SECRET` in `.env` (SHARED) and on both Vercel projects, with each project's `HOST_API_URL`; the `/host` route in the Caddyfile (§3).
2. With the agent stopped, the samples copied from `serverstats` into `data\host.sqlite` (`pnpm --filter @mb/host-agent migrate-serverstats`, a one-off that reads `MONGODB_URI`; a sample already in the file stays), then the agent started on the new build.
3. Once the file held every minute sample (19,915, from 2026-10-17) and the recorded energy totals matched the cloud's, `serverstats` was exported to `backups\serverstats-2026-10-31\` (`mongodump`, 21,555 samples) and dropped from the cluster. `mongorestore` from that folder brings it back.

---

## 12. PredictionMarketBot (the third bot)

PredictionMarketBot trades Kalshi's event contracts in its own Alpaca paper account. Its design is in [PREDICTION.md](PREDICTION.md); the plan and the research behind it are in [plans/PREDICTION.md](plans/PREDICTION.md).

It runs in the same stack as the other two bots and is just as independent of them: its own images, containers, ports, variables, database and database users, history database, lease, stream secret and paper account. At runtime it shares only what they share: the scraper, the model server, the search service, the history service, the MongoDB server and the server's IP address.

The server has run Linux since 2026-11-19: Docker Engine, Caddy under systemd at `/etc/caddy`, and the dashboards' deploys through `systemd-run`. The sections above still describe the Windows setup. The commands in this section are for the Linux shell, run from the repo root (`~/GitHub/marketbots`).

What runs:

| Service | Where | Memory cap | Networks |
| --- | --- | --- | --- |
| `prediction-engine` | 127.0.0.1:8791: the live stream and the health checks, which Caddy forwards; the dashboard calls its signed `/v1/status` and `/v1/commands` over the compose network (`http://prediction-engine:8791`) | 1 GB | `default` (the internet), `ai` (llm, search, history), `db` |
| `prediction-web` | 127.0.0.1:3103 (the container's port 3000) | 512 MB | `web`, `db` |

Its memory use at rest isn't measured yet (§5.5); its largest structures are the universe in memory and the news engine's entity index.

- **Its own Alpaca paper account**, started at $10,000, with its own keys (`PREDICTION_ALPACA_API_KEY`, `PREDICTION_ALPACA_SECRET_KEY`), never the stock bot's: every P&L number comes from the account. Only the engine gets the keys. Alpaca's rate limit (200 requests a minute) is per account, so this bot and the stock bot don't share one.
- **No market-data stream on Alpaca.** Prices come from Kalshi's public API, which needs no key. Alpaca is asked only for the account, the orders, and its own quote before each order, over REST, plus the `trade_updates` stream. So the one-data-connection-per-account limit (§1) doesn't apply here. The ground rule still does: never run a second engine, script or notebook that trades with these keys ([AGENTS.md](../AGENTS.md) rule 2).
- **`PREDICTION_ODDS_API_KEY`**: The Odds API's free plan (500 credits a month). It gives the sports model its lines for the leagues ESPN shows none for. It is optional: without it, those leagues get no model price.
- **Without the Alpaca keys** the engine runs everything but trading: the universe, quotes, models, news, history and the dashboard's markets. It says so in Admin and Discord (§12.8).
- **Its databases**: `predictionmarketbot` (users `prediction_engine` and `prediction_web`) and the history database `prediction_history`. Both live on the existing `mongo` and `history` volumes (§12.3).

### 12.1 Its variables

All of them are in `.env`'s PREDICTION section, beside the shared ones; `.env.example` lists each with a comment. compose renames them for each container (§3.1).

- **The engine** gets what §3.2's table lists for the other engines, with its own values:
  - `STREAM_PORT` 8791;
  - `MONGODB_URI` as `prediction_engine`, with `MONGO_PREDICTION_ENGINE_PASSWORD`;
  - `HISTORY_URL` as `prediction_history`, with `HISTORY_PREDICTION_PASSWORD`.

  From its section:
  - `PREDICTION_MONGODB_DB_NAME` (`predictionmarketbot`);
  - `PREDICTION_STREAM_TOKEN_SECRET`, `_STREAM_ALLOWED_ORIGINS` (`https://predictionmarketbot.app`), `_STREAM_TRUST_PROXY`;
  - `PREDICTION_DISCORD_WEBHOOK_URL`, `_DASHBOARD_URL`, `_LOG_LEVEL`;
  - `PREDICTION_ALPACA_API_KEY`, `_ALPACA_SECRET_KEY`, `_ODDS_API_KEY`;
  - optionally `PREDICTION_STARTING_CAPITAL` (first boot only), `_EVENT_RETENTION_DAYS`, `_STREAM_MAX_CLIENTS` and `_ENGINE_INSTANCE`.

  Like the other engines, it also gets the SHARED section's news and research keys.
- **The dashboard** gets the `prediction-web` column of §3.4's table.
- **The passwords**:
  - `HISTORY_PREDICTION_PASSWORD` (§3.6);
  - `MONGO_PREDICTION_ENGINE_PASSWORD` and `MONGO_PREDICTION_WEB_PASSWORD` (§3.8). `mongo` also gets `PREDICTION_DB`, the database's name (from `PREDICTION_MONGODB_DB_NAME`), for `init.js`.

After changing one, recreate what reads it: `docker compose up -d prediction-engine` for the engine (§12.6), `docker compose up -d --no-build prediction-web` for the dashboard.

### 12.2 Caddy

Caddy runs on the Linux host under systemd:
- its config is `/etc/caddy/Caddyfile`, which belongs to root: edit it with sudo;
- the access log is `/var/log/caddy/marketbots.log`;
- the ban list is `/etc/caddy/marketbots-banned.caddy`.

Its admin API listens on 127.0.0.2:2019, as before (§2). The owner installed the bot's three sites on 2026-12-02, beside the other bots'; they import the same snippets, `(webapp)` and `(engine)` (§2):

```caddy
predictionmarketbot.app {
	import webapp
	reverse_proxy 127.0.0.1:3103
}

www.predictionmarketbot.app {
	redir https://predictionmarketbot.app{uri} permanent
}

engine.predictionmarketbot.app {
	import engine 127.0.0.1:8791
}
```

After editing, reload. Either command works; Caddy refuses a config that doesn't load and keeps running the old one:

```bash
sudo systemctl reload caddy
# or, without sudo, post the file to the admin API:
curl -sS -H 'Content-Type: text/caddyfile' --data-binary @/etc/caddy/Caddyfile http://127.0.0.2:2019/load
```

**DNS** is at Vercel, like the other domains (§2): `predictionmarketbot.app` (`@`), `www` and `engine` are A records to the server's public address, and the CAA records allow Let's Encrypt. The certificates arrived within seconds of the reload. A site answers 502 while its container is down.

### 12.3 The database and the history store

Both live on the existing volumes, `marketbots_mongo-data` and `marketbots_history-data`, which are never recreated ([AGENTS.md](../AGENTS.md) rule 6). The new database, users and role were created inside them.

These are the commands used on 2026-12-02, 23:47–23:52 PT, at a quiet moment between both bots' agent episodes:

```bash
# MongoDB: recreate mongo with the new variables (both bots' database pauses for a few seconds), then run init.js.
# It is idempotent: it adds the prediction_dashboard role and the prediction_engine and prediction_web users.
docker compose up -d --no-deps mongo
docker compose exec -T mongo mongosh --quiet /etc/mongo/init.js

# The history store: recreate history and its backup with the new variables, then create the role and the database
# by hand (the history image runs initdb.sh by itself only on an empty volume).
docker compose up -d --no-deps history history-backup
docker compose exec -T -e HISTORY_DATABASES=prediction_history -e POSTGRES_USER=postgres history sh /docker-entrypoint-initdb.d/10-history.sh
```

The last command runs the script a new volume would run (`packages/history/docker/initdb.sh`), for `prediction_history` only. It creates the role, with `HISTORY_PREDICTION_PASSWORD`, and its database, with TimescaleDB and pgvector.
- **It isn't idempotent**: a second run fails on `create role` and changes nothing.
- **The tables** come from the engine's migrations, on its first start.
- **On a new server**, none of this is needed: `init.js` (§4) and the history service's first start create all three bots' databases.

Look inside:

```bash
docker compose exec mongo sh -c 'mongosh --quiet -u root -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin predictionmarketbot --eval "db.markets.countDocuments({ tradable: true })"'
docker compose exec history psql -U postgres -d prediction_history -c "select symbol, count(*), max(t) from bars_1m group by 1 order by 2 desc limit 10"
```

Backups need nothing extra:
- `mongo-backup`'s daily dump covers the whole server, this database included (§6.6);
- `history-backup` dumps `prediction_history`'s news archive with the other bots' (§6.4).

### 12.4 The model server's fourth slot

Since 2026-12-02, `llm` runs with `--parallel 4` (it was 3): one slot per bot and one for the news summaries.
- **Memory**: all four slots share the same unified 96k-token KV cache (`--kv-unified`), so the fourth slot cost no GPU memory; usage was unchanged after the change.
- **Speed**: a single stream ran at 65 tokens a second after the change. More streams at once mean fewer tokens a second each. At the busiest moments, the agents' slow-model breaker (35 tokens a second) can pause their entries until the model speeds up again (§9).
- **The restart**: `llm` was recreated in the same quiet window as `mongo` and `history` (§12.3). Recreating it reloads the model, which leaves every bot without AI for about a minute; do it between episodes (§5.1).

### 12.5 Deploy and checks

```bash
docker compose up -d --build prediction-engine        # only the prediction engine, between its agent's episodes
docker compose ps prediction-engine prediction-web    # "healthy"
docker compose logs -f prediction-engine              # JSON lines; the history is in logs/prediction-engine/<UTC date>.log
curl http://127.0.0.1:8791/healthz                    # {"ok":true}
curl http://127.0.0.1:8791/readyz                     # {"ready":true} once trading-ready
curl https://engine.predictionmarketbot.app/healthz   # through Caddy
curl -sI http://127.0.0.1:3103/robots.txt             # the dashboard: 200
curl -sI https://predictionmarketbot.app/             # through Caddy
```

- **The engine** deploys by name, like the others (§5.1). Pick a moment when its agent isn't in an episode: the Agent page's live feed shows no model call running. Its positions need nothing from the engine to be safe, since the most one can lose is its cost; their take-profits and stops wait about a minute. A change in a package every engine uses means deploying all three, one at a time.
- **The dashboard** deploys itself on every commit to `main`: `docker/web/autodeploy.mjs` lists `prediction-web` beside the other two (§8.2). On Linux, the git hooks start it as a transient user unit (`systemd-run --user`). Follow it with `journalctl --user -u 'marketbots-web-deploy-*'` and in `logs/autodeploy/`. A failure goes to the bot's Discord channel.

The first log lines, in this order, as for the other engines (§4):

1. `starting PredictionMarketBot engine`, with `broker: "alpaca paper"` (without keys: `"none (no keys: no trading)"`)
2. `engine lease acquired`
3. `stream server listening` (port 8791)
4. `engine running`

Then, within a minute or two (about 61 pages from Kalshi), `universe refreshed` with the counts of open, tradable, modeled and edge markets. There should be no `"level":"error"` lines.

Then check Admin → System:
- the Alpaca and Kalshi cards are green;
- the models' feeds are green; the Odds API shows *disabled* without its key;
- about 63 news sources are listed.

### 12.6 Adding or rotating its keys

```bash
nano .env                                         # PREDICTION_ALPACA_API_KEY, _SECRET_KEY, PREDICTION_ODDS_API_KEY…
docker compose up -d prediction-engine            # recreates the engine with the new values (no rebuild)
docker compose up -d --no-build prediction-web    # only after a value the dashboard reads (§3.4)
```

- The engine reads its keys only when it starts: `docker compose restart` keeps the old values.
- New keys for the same paper account change nothing else.
- Keys for a different account mean starting over (§12.7).
- Never print `.env` or paste a key anywhere (§3.3).

### 12.7 Starting over

A new start means a new Alpaca paper account and an empty database, together:

1. In Alpaca's dashboard, create a new paper account with $10,000, and its API keys.
2. `docker compose stop prediction-engine`
3. Drop the database as root. The users and the role live in `admin`, so they stay:

   ```bash
   docker compose exec mongo sh -c 'mongosh --quiet -u root -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin predictionmarketbot --eval "db.dropDatabase()"'
   ```

4. Put the new keys in `.env`, then run `docker compose up -d prediction-engine`.

The engine starts fresh books with the default settings: Admin's earlier changes are gone, and `PREDICTION_STARTING_CAPITAL` seeds the starting capital.

Always do the two steps together:
- On the old account, a fresh database would find positions it has no plans for. It adopts what its own orders of the last 14 days bought, and reports the rest.
- Old books on a new account would mix the old account's orders, settlements, forecasts and daily records with the new one's.

`prediction_history` can stay: its bars and news are still true. Never touch the volumes.

### 12.8 Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| The broker isn't configured: Admin → System's Alpaca row says *Keys: not set: everything runs but trading*, the Live page's engine card *no keys*, the heartbeat `broker.configured: false`; a *No Alpaca keys* warning in Discord at start; entries rejected with `no Alpaca keys: the bot trades nothing` | `PREDICTION_ALPACA_API_KEY` or `_SECRET_KEY` is empty in `.env`, or the engine wasn't recreated after they were added (§12.6). Everything else runs. |
| Alpaca REST *down*, 401s in the logs | The keys are wrong or old: a new paper account has new keys. |
| An entry fails with *Alpaca refused the order: cannot open no while yes is held for this market* (403) | Alpaca refuses holding both sides of a market, or an open order on the other side. The bot's own check (no position or open order on the market) should stop that first, so something traded the account outside the bot, or a fill landed between the check and the order. The decision fails and the order keeps Alpaca's message (`reject_reason`); nothing else happens. |
| Kalshi `429` in the logs, Admin's Kalshi card *degraded* | Kalshi's public rate limit. The client paces itself to 5 requests a second and retries with backoff, honoring `Retry-After` (up to 6 tries); quotes and the universe catch up by themselves. If it persists, lower `universe.watch_size` in Admin, and check that nothing else on the server polls Kalshi hard (the other bots' odds sources read it too, from the same IP). |
| The `odds_api` feed says *N credits spent today (cap 16), M left this month*, and NBA, NHL, college basketball or MLB markets have no model price | The day's cap (`models.sports.odds_api_daily_credits`) or the month's 500 credits are spent. Pulls resume the next New York day, or the next month. To stretch the credits, turn off `models.sports.spreads_and_totals` (1 credit a pull instead of 3) or drop leagues. *disabled: no ODDS_API_KEY*: the key isn't set. A 401 in its error: the key is wrong. |
| The `espn` feed or the `espn:*` news sources *degraded* with 403s | ESPN (Akamai) refuses some User-Agents. The engine's own descriptive one (`DEFAULT_USER_AGENT` in `apps/prediction-engine/src/util/http.ts`) was accepted on 2026-12-02. Test a scoreboard URL from the server with `curl -A`. If ESPN now refuses it, the User-Agent has to change in the code. |
| `initdb: PREDICTION_HISTORY_PASSWORD is not set` when creating the history database | `HISTORY_PREDICTION_PASSWORD` is missing from `.env`, or `history` wasn't recreated after it was added (§12.3). |
| `MongoDB connection failed; retrying` with `Authentication failed` | The prediction users don't exist yet (run `init.js`, §12.3), or a `MONGO_PREDICTION_*` password changed without running `init.js` again (§3.8). |
| No tradable markets on the Markets page | Kalshi is unreachable (the Kalshi card), or the filters are too strict (Admin → Universe and Entries). Admin's *Refresh markets* (`universe.refresh`) rebuilds the universe at once and says what it found. |
