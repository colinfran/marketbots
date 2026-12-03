# Contract snapshots

These files record what each bot does today. They were first generated from the code as it was moved in unchanged (crypto and stock) or as it was built (prediction). Since then they change only with an approved behavior change. A refactor must leave every file here byte-identical.

## The rule

The tests compare what the code produces now with these files, and fail on any difference.

**A diff means behavior changed.** Do one of two things:

- Revert the change, or
- Make it its own owner-approved commit with a reason, then regenerate.

Never regenerate just to make a refactor pass.

## Running and regenerating

The tests run as part of each engine's normal suite (`pnpm test`).

To rewrite the files after an approved change:

```sh
UPDATE_CONTRACTS=1 pnpm --filter @mb/crypto-engine test
UPDATE_CONTRACTS=1 pnpm --filter @mb/stock-engine test
UPDATE_CONTRACTS=1 pnpm --filter @mb/prediction-engine test
```

Regenerating also deletes snapshots that nothing produces any more. Review the diff before you commit.

Output format:

- JSON: `JSON.stringify(value, null, 2)` plus a final newline, with keys in the order the code produces them.
- Dates as ISO strings, Maps as objects, Sets as arrays.
- LF line endings.

## Where the tests live

| Bot | Tests | Snapshots |
| --- | --- | --- |
| crypto | `apps/crypto-engine/test/contracts/*.test.ts` | `contracts/crypto/` |
| stock | `apps/stock-engine/test/contracts/*.test.ts` | `contracts/stock/` |
| prediction | `apps/prediction-engine/test/contracts/{schemas,catalog,sources,agent}.test.ts` | `contracts/prediction/` |

Each folder has a `snapshot.ts` helper and four test files:

- `schemas.test.ts`
- `catalog.test.ts`
- `sources.test.ts`
- `agent.test.ts`

None of them use the database.

## What each file is

These are the same for every bot, except where noted.

| File | What it holds | Test |
| --- | --- | --- |
| `default-settings.json` | `DEFAULT_SETTINGS` | schemas |
| `settings.schema.json` | The settings zod schema as JSON Schema (`z.toJSONSchema`, zod 4). It has an `input` and an `output` view; only `output` sets `additionalProperties: false`. | schemas |
| `settings-validation.json` | What the settings schema accepts or rejects, and the error it gives: the defaults, each `superRefine` rule broken once, and unknown keys. Refinements have no JSON Schema form, so this file covers them. | schemas |
| `commands.schema.json` | The dashboard-to-engine command schema as JSON Schema, plus `COMMAND_LABEL`. | schemas |
| `db.json` | `COLLECTIONS` (the collection-name map) and `INDEXES`. Crypto also has the terminal order statuses; stock has the filled-orders filter; prediction has the Markets page's projection (`MARKET_LIST_FIELDS`). | schemas |
| `events.json` | Every event type: the keys of `EventDataMap`, read with the TypeScript checker, and each type's data keys (`?` marks optional ones). Also `OWNER_ONLY_EVENTS`, `EPHEMERAL_EVENTS`, the event and stream protocol versions, and the envelope and client-frame schemas. | schemas |
| `constants.json` | Plain domain constants: wire kinds, category severity bases, tier factors and notable reasons for every bot. Crypto adds its strategies; stock its phases, setups and option constants; prediction its fee, order prefix, outcomes, categories, models, entity kinds, sports leagues, margin and total standard deviations, and the calibration's horizons and series. | schemas |
| `ai.schema.json` | Crypto and stock only: the structured-output schemas the AI must answer with, and their enums. Crypto: the decision report. Stock: bot report, decision and option order. | schemas |
| `wire-catalog.json` | Every news source as `main.ts` hands it to the Wire, in catalog order. Each entry has its id, kind, url, interval, tier, and the other plain fields that define behavior. Functions are listed by name, with two exceptions: `urlFor` is called for two sample symbols, and `headers` is called with an env whose every variable reads `<NAME>`. | catalog |
| `parsed/<fixture>.json` | One file per saved source payload in `apps/<bot>-engine/test/fixtures/wire/`: what the source's parser makes of it. See below. | sources |
| `agent/system.txt` | The agent's system message as the model gets it: the bot's agent prompt, then the tool list and the turn protocol from `@mb/agent` (at the P1 step limit). | agent |
| `agent/schemas.json` | Each agent tool's name, description and argument schema, and the answer schema the grammar enforces. | agent |
| `agent/meta.json` | The agent prompt version and the fixed agent limits (watches, notes, priorities). | agent |

### Parsed source fixtures

Each file names the fixture and the parser that ran.

- **Catalog parser first.** When the fixture belongs to a catalog entry, that entry's own parser runs:
  - rss or telegram parse, then `refine`
  - statuspage
  - json `map`
  - diff `entries` and `describe`
  - html `mapHtml`
- **Otherwise,** the exported source function that the entry's poller calls.
- **Watched metrics.** Some sources feed a `MetricWatcher`. On a fresh watcher the first reading is only a baseline, so these files also list every reading the parser extracted.
- **Fixed inputs.** The clock and symbol sets are fixed in the test files.

If a fixture is added, its test fails until the fixture gets a parser entry and a snapshot.

## Known limits

- **Some outputs are legitimately empty.** For example, a status page with no incidents, or a watcher's first, baseline reading. The intermediate data is kept wherever the parser exposes it.
- **The prediction catalog is snapshotted with the weather model's forecast hook wired**, so `wire-catalog.json` lists `nws:forecasts`, which the live engine doesn't start yet (docs/PREDICTION.md, *News engine*).
