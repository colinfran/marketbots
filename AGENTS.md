# AGENTS.md

Conventions for anyone, human or AI agent, changing this repo. Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) first, then the design doc of the bot you touch ([docs/CRYPTO.md](docs/CRYPTO.md), [docs/STOCK.md](docs/STOCK.md), [docs/PREDICTION.md](docs/PREDICTION.md)). Running the stack: [docs/SERVER.md](docs/SERVER.md).

## Ground rules

1. **Paper trading only.** Never add a live-trading code path.
2. **Never run two engines against the same broker state.** The live engines run in the `marketbots` stack on the server. Anything else that boots an engine (staging, smoke tests, local dev) uses:
   - its own database (`<bot>_staging`, `<bot>_dev`), never the live one;
   - a **copy** of the wallet volume, never the live one (on a fresh database the crypto engine resets whatever wallet it is given);
   - never the live Alpaca keys, stock's or prediction's (each bot has its own paper account; one market-data connection per account: they would knock out the live engine's prices).

   `compose.smoke.yml` does all three.
3. **Live settings change only through the audited `settings.update` command**: from the dashboard's Admin page, or by an agent once the owner has approved the specific change in the conversation. The agent sends the same command the Admin page sends, to the engine's signed `POST /v1/commands` (loopback ports 8787/8788, signed with the bot's `STREAM_TOKEN_SECRET`, an `actor` that names the agent), so the engine validates it and audits it; then it reads the settings back. Never write settings to a live database directly or from scripts. Editing `DEFAULT_SETTINGS` is not a settings change: it doesn't reach a running bot. Staging databases are throwaway, so scripts may change their settings.
4. **Never commit env files** (`.env`, `.env.local`); only `.env.example` is committed, and it never holds a real value. Never print, log or copy secret values: that includes `docker compose config` without `--quiet` and the env section of `docker inspect`. A new variable goes into the right section of `.env.example` (SHARED without a prefix if every bot uses the same value, else the bot's section as `CRYPTO_*` / `STOCK_*` / `PREDICTION_*`), into the `environment` of each service that reads it in `compose.yml` (under the name the code reads; the dashboards `crypto-web`, `stock-web` and `prediction-web` included), and, if a dashboard reads it, into the table in [docs/SERVER.md §3.4](docs/SERVER.md#34-what-each-dashboard-container-gets).
5. **LF line endings** everywhere (`.gitattributes`: `* text=auto eol=lf`; run `git config core.autocrlf false` in your clone). The engines run in Linux containers, and Dockerfiles, YAML and env files break with CRLF. To copy files from the old repos, `git archive HEAD` the whole tree; never copy from a working tree or archive a `HEAD:<path>` subtree (that skips the root `.gitattributes` and writes CRLF on Windows).
6. **Never touch the paper wallet volume** `cryptomarketbot_kraken-paper`: no `down -v`, no `docker volume rm`, and it stays `external` in `compose.yml` ([docs/SERVER.md §6](docs/SERVER.md#6-the-paper-wallet-volume)). The same goes for `marketbots_history-data`: its news archive is the only copy of news older than 30 days ([§6.4](docs/SERVER.md#64-the-history-stores-volume-and-backups)), and for `marketbots_mongo-data`: the books of every bot, backed up daily into `backups/mongo/` ([§6.6](docs/SERVER.md#66-the-database-volume-and-its-backups)); the crypto engine must never start on a database without its `accounts` document (it would reset the wallet). Never `docker volume prune`: other stacks share this Docker.
7. **One bot's change never redeploys another bot.** Deploy engines by name (`docker compose up -d --build <bot>-engine`). The dashboards deploy by name too, by themselves on every push to `main` whose CI passes (a change that doesn't touch a dashboard's image leaves its container running, [docs/SERVER.md §8](docs/SERVER.md#8-the-web-apps)). Never `docker compose up -d --build` without names. `mongo` is shared: recreating it pauses every bot's database for a few seconds, so do it only at a quiet time, between agent episodes.
8. **Never run two fan controllers.** The host agent sets the server's motherboard fans only with `FAN_CONTROL=on` in `.env`, and only when nothing else does ([docs/SERVER.md §11.4](docs/SERVER.md#114-fans)). After a change to its fan code, restart its task with someone at the machine and check the RPMs follow.

## Package boundaries

Dependency direction:

```
@mb/core ◀── @mb/crypto-core, @mb/stock-core, @mb/prediction-core
@mb/core ◀── @mb/engine-kit ◀── @mb/wire, @mb/history
@mb/wire ◀── @mb/agent
@mb/core ◀── @mb/ui, @mb/web-kit
```

(`A ◀── B` means B imports A.) Apps depend on packages; packages never import apps. **No bot's package or app ever imports another bot's** (crypto, stock, prediction).

ESLint enforces this with `no-restricted-imports`, built by `boundaries(owner)` in [packages/config/eslint.mjs](packages/config/eslint.mjs). Each package's `eslint.config.mjs` names its owner:

- `nodeConfig("<bot>")` (`crypto`, `stock`, `prediction`; the list is `BOTS` in `eslint.mjs`) for engines and bot core packages, `nextConfig("<bot>")` for dashboards. Bot code may not import an app, or any `@mb/<other bot>-*` package.
- `nodeConfig("<name>")` for a shared package (`core`, `engine-kit`, `wire`, `history`, `agent`, `ui`, `web-kit`). It may import only itself, `@mb/config` and its entry in the `SHARED` map in `eslint.mjs`.
- `nodeConfig("host-agent")` for the Windows host agent (`apps/host-agent`): it imports only `@mb/core` (its entry in `SITES`).

Beyond what the rule checks:

- A bot's core package depends only on `@mb/core` (the rule would allow any shared package there; don't use that).
- Import code by package name, never by a relative path into another package (`../../packages/...`): relative paths bypass the rule. Config files (`tsconfig.json` `extends`) are the exception.
- Don't disable the rule. If code is needed across a boundary, it belongs in a shared package lower down.

## Adding shared code

The shared packages are `packages/config`, `packages/core`, `packages/engine-kit`, `packages/wire`, `packages/history`, `packages/agent`, `packages/ui` and `packages/web-kit` ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#shared-code)).

1. **Pick the package**: `core` (pure, no I/O), `engine-kit` (engine runtime), `wire` (news engine), `history` (the history store), `agent` (the agent runtime), `ui` (client-safe React), `web-kit` (server-only dashboard helpers).
2. **Share only what every bot means the same thing by.** If sharing would need a flag that switches between two behaviors, keep the code per bot. Pass what genuinely differs (a constant, an HMAC prefix, a time zone, a Discord username) in as a parameter; no `if (bot === "crypto")` in shared code, and no bot-specific constants.
3. **A new package** `packages/<name>/` (copy `packages/crypto-core` as the template):
   - `package.json`: `"name": "@mb/<name>"`, `"private": true`, `"type": "module"`, `"exports": { "./*": "./src/*.ts" }`, `test` / `typecheck` / `lint` scripts, and `"@mb/config": "workspace:*"` in devDependencies.
   - `tsconfig.json` extending `../../packages/config/tsconfig.base.json`.
   - `eslint.config.mjs`: `export default nodeConfig("<name>")`, and the name with its allowed imports in `SHARED` in `packages/config/eslint.mjs` if it isn't there yet.
   - `vitest.config.mts` if it has tests (`@mb/config/vitest.mjs` has the engine and web presets).
   - Then `pnpm install` to link it.
4. **Consumers** add `"@mb/<name>": "workspace:*"` to their dependencies and import by subpath: `@mb/core/math` is `packages/core/src/math.ts`.
   - Packages ship TypeScript source, with no build step and no `dist/`.
   - Engines need nothing more: esbuild bundles the source, and the engine Dockerfiles copy `packages/` whole.
   - Dashboards also list the package in `transpilePackages` in `next.config.ts`, and a package a dashboard imports must be `COPY`ed in `docker/web/Dockerfile`: its image copies only the app and the packages it uses, so without it the build fails, and a change to the package wouldn't redeploy the dashboard ([docs/SERVER.md §8.1](docs/SERVER.md#81-the-image)). The landing page on Vercel builds when a package in its `dependencies` changes.
   - For `@mb/ui`, each app's `globals.css` also needs an `@source` for the package: Tailwind v4 doesn't scan workspace symlinks by itself.
5. **Update the tables** in docs/ARCHITECTURE.md.

**No mirrored code is left:** the news-engine files that used to be kept in sync by hand now live once in `packages/wire`. If you find yourself making the same change in several bots, it probably belongs in a shared package.

## Refactors preserve behavior, and that is proven

- **Move first, refactor second.** Move code as-is into its package, then parameterize, one deployable step at a time.
- **Contract snapshots** under `contracts/<bot>/` record today's behavior: `DEFAULT_SETTINGS`, the settings and command JSON schemas, `INDEXES`, event type lists, the wire catalog, rendered prompts for fixed contexts, and parsed items for every source fixture. The tests that produce and compare them live with each engine's tests (e.g. `apps/crypto-engine/test/contracts/`) and run in `pnpm test`.
- **A snapshot diff means a behavior change.** Stop. Revert it, or make the change its own owner-approved commit with a reason. Never regenerate snapshots to make a refactor pass.
- **Regenerate only for an approved behavior change**, and commit the snapshot diff with it:

  ```bash
  UPDATE_CONTRACTS=1 pnpm --filter @mb/crypto-engine test
  ```

  In PowerShell: `$env:UPDATE_CONTRACTS = "1"; pnpm --filter @mb/crypto-engine test; Remove-Item Env:UPDATE_CONTRACTS`.
- **Test counts** never go down (1,104 across the repo on 2026-10-30: 1,072 after the timed cycles, the seed, the backtester, the core book and the old AI runner were removed with their tests, then the host agent's 32).
- A commit that changes behavior names the change in its message.

## Gate, commit, deploy

After each change:

1. **Gate**: `pnpm typecheck && pnpm test && pnpm lint && pnpm build`, all green (the baseline had no warnings; keep it that way). (Git Bash or PowerShell 7; Windows PowerShell 5.1 has no `&&`, so run them one by one there.) Refactors also need unchanged contract snapshots, and a change to engine startup, a Dockerfile or `compose.yml` a boot test of the new engine images with `compose.smoke.yml` ([docs/SERVER.md §6.3](docs/SERVER.md#63-boot-testing-new-images-against-a-copy)).
2. **One commit.** The owner pushes it to GitHub. That deploys the landing page on Vercel and, once the `CI` workflow passes on the commit, the dashboards: the server's autodeploy service builds them from a clean checkout of it ([docs/SERVER.md §8.2](docs/SERVER.md#82-deploys)); check `logs/autodeploy/`. A commit that is only on the server deploys nothing.
3. **Deploy the engines** whose images changed: `docker compose up -d --build <bot>-engine` (a change in a package several engines use means each of them). Timing and the after-deploy checks: [docs/SERVER.md §5](docs/SERVER.md#5-everyday-operations). Never deploy an engine in the middle of an agent episode. The host agent isn't in compose: build it and restart its task ([§11.3](docs/SERVER.md#113-deploy-restart-logs)).

## Docs

- A bot's behavior changes → its design doc (docs/CRYPTO.md, docs/STOCK.md).
- Shared packages, layout or topology change → docs/ARCHITECTURE.md.
- Stack, the env file, deploys or the web apps change → docs/SERVER.md.
- Each web app keeps its own `apps/*-web/AGENTS.md` (Next.js notes). `next dev` rewrites its block; leave those files alone.

## Notes for agents on the Windows server

- The default shell is Windows PowerShell 5.1; Git Bash is also available. Bash heredocs that contain backticks or `${` get mangled by the tool layer: write files with an editor or file-writing tool.
- Read-only Docker commands (`docker ps`, `docker compose ps`, `docker compose logs`, `docker volume ls`) are always fine. Anything that stops, starts or recreates a `marketbots-*` container is a deploy and follows the rules above.
