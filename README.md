# StateReplay

[![CI](https://github.com/binharold/statereplay/actions/workflows/ci.yml/badge.svg)](https://github.com/binharold/statereplay/actions/workflows/ci.yml)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)
![Scarb 2.22.0](https://img.shields.io/badge/scarb-2.22.0-orange)
![starknet-devnet 0.12.0](https://img.shields.io/badge/starknet--devnet-0.12.0-555555)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Rehearse Starknet contract upgrades and storage migrations on isolated local Devnet snapshots before running them on mainnet.**

StateReplay deploys your contract, builds its pre-migration state, snapshots the chain with `devnet_dump`, and compares every candidate migration runbook side-by-side against an untouched baseline node:

1. **Snapshot & Fork**: Restores the identical pre-migration state into two fresh local nodes (`baseline` and `migrated`) for each migration plan.
2. **In-Flight Monitoring**: Reads your probes on both nodes *between* plan transactions, catching half-migrated state that users or contracts could observe in intermediate blocks.
3. **Cryptographic Slot-by-Slot Storage Audit**: Extracts every block `state_diff`, recomputes Cairo storage addresses (`sn_keccak` and `pedersen`), verifies every moved variable and preserved slot, and surfaces any undecoded write as `NOT_CHECKED`.
4. **Post-Migration Differential Replay**: Replays user transactions on both nodes and compares transaction statuses, innermost Cairo panic messages, ABI-named contract events, and probe return values after every step.

<p align="center">
  <a href="#why-statereplay">Why StateReplay?</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#rehearsal-spec-reference">Spec Reference</a> ·
  <a href="#cli-reference">CLI</a> ·
  <a href="#ci-integration">CI Integration</a> ·
  <a href="#programmatic-api">API</a> ·
  <a href="#scope-and-limits">Scope &amp; Limits</a>
</p>

---

## Why StateReplay?

On Starknet, `replace_class_syscall` swaps contract code in place while leaving raw storage slots untouched. A class upgrade that renames or restructures storage variables—or splits migration calls across multiple transactions—can fail silently in ways that unit tests on fresh deployments miss:

- **In-flight block exposure**: Splitting an upgrade and its data migration across separate transactions leaves one or more blocks where the new class points at empty storage slots.
- **Silent storage loss**: If no getter reads a legacy mapping entry (such as an approval or niche configuration slot), getter-only checks can pass even when migration drops data.
- **Behavioral drift**: Subtle changes in revert order, panic reasons, or emitted events break downstream callers and indexers.
- **False-green blind spots**: Skipping checks or failing to inspect written slots hides risk. StateReplay refuses silent passes: if nothing is observed or a written slot cannot be decoded, the check becomes `NOT_CHECKED` and the run exits with code `1`.

---

## Example Output & Bundled Runbooks

The bundled example upgrades [`TokenV1`](contracts/src/token_v1.cairo) to [`TokenV2`](contracts/src/token_v2.cairo), migrating data from `balances` / `allowances` to `ledger` / `approvals` across four plans in [`examples/token-upgrade.rehearsal.json`](examples/token-upgrade.rehearsal.json):

```text
$ statereplay devnet examples/token-upgrade.rehearsal.json --quiet
Plan "atomic": PASS
  16 pass · 0 diff · 3 accepted · 0 not checked
  Phases: ✓ migration · ✓ storage · ≈ after-migration · ≈ spend · ≈ transfer
  Class replaced: TokenV1 → TokenV2.
  Storage: 4/4 slots written before the migration decoded, 4/4 slots written by it decoded; 4 entries compared.

  Accepted:
    version() (3 phases): "REVERT: entrypoint not found" → "2" — TokenV2 adds version(); TokenV1 has no such entrypoint

Plan "sequential": DIFF
  23 pass · 1 diff · 5 accepted · 0 not checked
  Phases: ✓ migration · ✗ after #1 upgrade · ≈ after #2 migrate_balances · ✓ storage · ≈ after-migration · ≈ spend · ≈ transfer
  First divergence: after #1 upgrade › balance(alice)
  In flight: 1 of 8 reads between the plan's 3 transactions differ from the baseline, so users can see a half-migrated contract. Run the plan as one multicall transaction, or pause the contract while it runs.

  DIFF  after #1 upgrade  balance(alice)  "100" → "0"

Plan "forgets-allowances": DIFF
  10 pass · 6 diff · 3 accepted · 0 not checked
  First divergence: storage › allowances[alice,bob] → approvals[alice,bob]

  DIFF  storage   allowances[alice,bob] → approvals[alice,bob]  "30" → "0"
  DIFF  spend     receipt                                       status: "OK" → "REVERT"; …; reason: (absent) → "ALLOWANCE"
  …

Plan "wrong-admin": DIFF
  First divergence: migration › #1 upgrade
  The plan stopped at #1 upgrade; nothing after it ran or was compared.

  DIFF  migration  #1 upgrade  "OK" → "REVERT: ADMIN"
```

*(Output above is shortened. Terminal output is colored automatically on a TTY, and `--format html` generates a self-contained single-page report with light/dark themes, phase timelines, and field-level diffs.)*

| Plan | Strategy | First Divergence | Lesson Demonstrated |
| --- | --- | --- | --- |
| `atomic` | Upgrade and both migrations in **one multicall tx** | None (`PASS`) | Zero in-flight exposure; new `version()` getter is explicitly accepted via `acceptedDiffs`. |
| `sequential` | Same three calls as **separate transactions** | `after #1 upgrade › balance(alice)` | Final post-migration state is valid, so only **in-flight reads** catch Alice's balance temporarily reading `0`. |
| `forgets-allowances` | Multicall that omits `migrate_allowances` | `storage › allowances[alice,bob] → approvals[alice,bob]` | **No probe reads allowances**, yet the storage audit catches the lost slot before user replay fails on `ALLOWANCE`. |
| `wrong-admin` | Non-admin (`bob`) calls `upgrade` | `migration › #1 upgrade` | Execution stops immediately on the `ADMIN` revert without running subsequent phases. |

---

## Quick Start

### 1. Instant Tryout (Node.js 22+ only)

Try the replay engine, CLI, and HTML/Markdown/JSON reporters immediately with no Cairo or Devnet installation required:

```sh
npm ci
npm test                                               # 219 unit & property tests (no network, no Devnet)
npm run demo                                           # in-memory token replay (exits 0: PASS)
npm run demo -- --broken                               # simulates dropped allowances (exits 1: DIFF)
npm run demo -- --broken --format html -o demo.html    # standalone HTML report
```

### 2. Full Starknet Devnet Rehearsal

To rehearse real Cairo contracts against local Devnet nodes, install [Scarb](https://docs.swmansion.com/scarb/) `2.22.0` and [starknet-devnet](https://github.com/0xSpaceShard/starknet-devnet) `0.12.0`, then compile the example contracts:

```sh
(cd contracts && scarb build)
npm run rehearse                                       # runs all 4 plans in examples/token-upgrade.rehearsal.json
npm run rehearse -- --plan atomic                      # runs only the passing plan (exits 0)
npm run rehearse -- --format html -o report.html       # generates a standalone HTML report
npm run test:devnet                                    # Devnet integration + seeded differential tests
```

> [!NOTE]
> All spawned Devnet instances bind exclusively to loopback (`127.0.0.1`) using deterministic flags (`--seed 42 --start-time 1700000000`) and Devnet's predeployed accounts. Nodes are terminated automatically when the command completes. No external RPC endpoints, private keys, or credentials are used.

---

## How It Works

```mermaid
flowchart TD
    S["Seed Devnet Node (Declare, Deploy, Setup)"] --> D["devnet_dump Snapshot + Baseline state_diff History"]
    D --> P["Rehearse Plans (2 Concurrent Plans)"]
    P --> B["Restore Baseline Node"]
    P --> M["Restore Migrated Node"]
    M --> TX["Execute Plan Transactions (migration phase)"]
    TX --> IF{"More Plan Txs?"}
    IF -- "Yes" --> INFLIGHT["Compare Probes on Both Nodes (after #n phase)"]
    INFLIGHT --> TX
    IF -- "No" --> HIST["Read Block state_diffs + Recompute Storage Slots (storage phase)"]
    B --> HIST
    HIST --> AFTER["Compare Probes (after-migration phase)"]
    AFTER --> STEPS["Replay User Steps on Both Nodes"]
    STEPS --> CMP["Compare Receipts, Events, Reverts, and Probes per Step"]
    CMP --> OUT["Render text / markdown / html / json Report"]
```

### Phase Order

Every plan executes checks in a deterministic sequence:

1. `migration` — executes each plan transaction on the migrated node and asserts `OK`. Stops immediately on the first revert.
2. `after #<n> <call>` — after every plan transaction except the last, reads all active probes on both nodes to detect intermediate-block divergence.
3. `storage` — audits all baseline and migration storage writes slot by slot.
4. `after-migration` — reads all probes on both nodes once the migration completes.
5. `<step.id>` — replays each user transaction in `steps` on both nodes, comparing `receipt` first (`status`, `reason`, contract `events`), followed by all `probes`.

### In-Flight Exposure Detection

Between consecutive transactions in a multi-transaction plan, Starknet mines intermediate blocks that anyone can query or call. StateReplay flags any unaccepted probe divergence in `after #n …` phases and recommends one of two patterns:

- Bundle dependent upgrade and migration calls into one atomic account multicall (`"calls": [...]`).
- Pause contract entrypoints during migration and document the expected intermediate read/revert behavior in `acceptedDiffs` scoped to the specific `after #n …` phase.

### Slot-by-Slot Storage Audit

StateReplay retrieves every `state_diff` via `starknet_getStateUpdate` on the seed node (pre-snapshot baseline) and the migrated node (post-snapshot migration blocks), then recomputes Starknet storage slot addresses:

```text
plain variable     sn_keccak(name)
map[k1]...[kn]     pedersen(...pedersen(sn_keccak(name), k1)..., kn) mod (2^251 - 256)
```

Values spanning multiple felts (`u256`, structs) are declared with `slots` and checked at `base + 0`, `base + 1`, ..., `base + slots - 1`. Candidate keys are gathered automatically from `0`, `$contract`, all predeployed account addresses, constructor/setup/plan calldata, and any extra entries in `storage.keys`.

| Audit Rule | Check ID Example | Behavior |
| --- | --- | --- |
| **Move** (`from` → `to`) | `allowances[alice,bob] → approvals[alice,bob]` | Fails if any non-zero `from[k]` pre-migration differs from `to[k]` post-migration, or if the migration writes to `to[k]` with no matching source. |
| **Preserve** | `admin`, `supply` | Fails if any declared variable outside `storage.moves`—or any newly written slot—changes value compared to baseline. |
| **Coverage** | `undecoded slots written by migration` | Reports any written slot address that matches no declared variable and candidate key as `NOT_CHECKED` with sample hex addresses. |

---

## Rehearsal Spec Reference

Rehearsal specs are validated against [`schema/rehearsal.schema.json`](schema/rehearsal.schema.json) with precise field-path errors (for example: `Invalid rehearsal spec at plans.atomic[0].calls[0].args[0]: expected $class: followed by a name from contracts`). See [`examples/token-upgrade.rehearsal.json`](examples/token-upgrade.rehearsal.json) for the full bundled runbook.

```json
{
  "$schema": "../schema/rehearsal.schema.json",
  "accounts": ["alice", "bob", "carol"],
  "contracts": {
    "TokenV1": "../contracts/target/dev/replay_fixture_TokenV1",
    "TokenV2": "../contracts/target/dev/replay_fixture_TokenV2"
  },
  "deploy": {
    "contract": "TokenV1",
    "caller": "alice",
    "constructor": ["@alice", "100"]
  },
  "setup": [
    {"caller": "alice", "call": "approve", "args": ["@bob", "30"]}
  ],
  "plans": {
    "atomic": [
      {
        "caller": "alice",
        "calls": [
          {"call": "upgrade", "args": ["$class:TokenV2"]},
          {"call": "migrate_balances", "args": ["3", "@alice", "@bob", "@carol"]},
          {"call": "migrate_allowances", "args": ["1", "@alice", "@bob"]}
        ]
      }
    ],
    "sequential": [
      {"caller": "alice", "call": "upgrade", "args": ["$class:TokenV2"]},
      {"caller": "alice", "call": "migrate_balances", "args": ["3", "@alice", "@bob", "@carol"]},
      {"caller": "alice", "call": "migrate_allowances", "args": ["1", "@alice", "@bob"]}
    ]
  },
  "probes": [
    {"id": "balance(alice)", "call": "balance_of", "args": ["@alice"]},
    {"id": "version()", "call": "version"}
  ],
  "steps": [
    {"id": "spend", "caller": "bob", "call": "transfer_from", "args": ["@alice", "@carol", "10"]}
  ],
  "storage": {
    "variables": {
      "admin": 0,
      "supply": 0,
      "balances": 1,
      "allowances": 2,
      "ledger": 1,
      "approvals": 2
    },
    "moves": [
      {"from": "balances", "to": "ledger"},
      {"from": "allowances", "to": "approvals"}
    ]
  },
  "acceptedDiffs": [
    {"id": "version()", "reason": "TokenV2 adds version()"}
  ]
}
```

### Top-Level Fields

| Field | Required | Description |
| --- | --- | --- |
| `$schema` | Optional | Path or URL to [`schema/rehearsal.schema.json`](schema/rehearsal.schema.json) for editor validation. |
| `accounts` | Required | `1` to `10` unique account names bound in order to Devnet's predeployed accounts (`@name`). |
| `contracts` | Required | Map of contract name to Scarb artifact prefix (resolves `<prefix>.contract_class.json` and `.compiled_contract_class.json` relative to the spec file). |
| `deploy` | Required | `{contract, caller, constructor?}` deployed to create the contract under test (`$contract`). |
| `setup` | Optional | Transactions executed before taking the `devnet_dump` snapshot. Every setup call must succeed. |
| `plans` | Required | Map of plan name to one or more transactions (`{"caller", "call", "args"?}` or multicall `{"caller", "calls": [...]}`). |
| `probes` | Required | Read-only calls (`{id, call, args?}`) or explicit gaps (`{id, skip}`) evaluated after migration, in flight, and after every step. |
| `steps` | Optional | User transactions (`{id, caller, call, args?}`, multicall, or `{id, skip}`) replayed on both nodes. |
| `storage` | Optional | `{variables, moves?, keys?}` enabling the slot-by-slot storage audit. `variables` maps names to map key counts (`0`–`3`) or `{keys, slots}` (`slots`: `1`–`16`). |
| `acceptedDiffs` | Optional | Expected differences (`{phase?, id, reason}`) surfaced as `ACCEPTED` without failing the run. |

### Calldata Felts & References

All `args` entries are strings (avoiding IEEE-754 precision loss on 251-bit felts):

| Syntax | Meaning |
| --- | --- |
| `"30"`, `"0x1e"` | Decimal or hexadecimal felt (`< FELT_PRIME`). |
| `"'ADMIN'"` | Cairo ASCII short string (up to 31 printable characters). |
| `"@alice"` | Predeployed account address declared in `accounts`. |
| `"$contract"` | Deployed contract address (disallowed inside `deploy.constructor`). |
| `"$class:TokenV2"` | Declared class hash of a contract listed in `contracts`. |

Arrays and `Span<T>` serialize with the length felt first (e.g. `"3", "@alice", "@bob", "@carol"`), and `u256` values take two felts (`low`, `high`).

### Transactions, Read Reverts & Gaps

- **Single vs. Multicall**: Every transaction in `setup`, `plans`, and `steps` supports either `{caller, call, args?}` or an atomic account multicall `{caller, calls: [{call, args?}, ...]}` (`1` to `32` calls).
- **Read reverts as values**: When a getter panics or does not exist in one class version, the adapter returns `"REVERT: <panic message>"` or `"REVERT: entrypoint not found"` as a comparable value rather than aborting. Infrastructure/network errors always throw.
- **Explicit coverage gaps**: Writing `{"id": "...", "skip": "reason"}` in `probes` or `steps` emits `NOT_CHECKED` with your explanation so known gaps stay visible in reports.

### Accepted Differences (`acceptedDiffs`)

```json
{
  "acceptedDiffs": [
    {"phase": "storage", "id": "admin", "reason": "upgrade transfers admin to multisig"},
    {"phase": "after #1 upgrade", "id": "balance(alice)", "reason": "contract is paused during migration"},
    {"id": "version()", "expected": {"before": "REVERT: entrypoint not found", "after": "2"}, "reason": "v2 adds version()"},
    {"phase": "spend", "id": "receipt", "reason": "v2 emits an extra event"}
  ]
}
```

- Entries without `phase` apply to every phase; phase-specific entries take precedence over global ones.
- Add `expected` to pin both normalized values, including JSON types and nested receipt fields. A version of `"3"` in this example produces `DIFF`. Within the selected scope, pinned rules take precedence over broad rules. An exact match on any pinned pair suffices.
- Spec validation checks every `phase` and `id` statically (including in-flight `after #<n> <call>` phases), turning typos into immediate errors.
- Any accepted entry that never matched a difference during a completed run is flagged under `unusedAcceptedDiffs` so stale exemptions are cleaned up. (When a plan aborts early in `migration`, unreached phases are not falsely reported as stale.)

---

## CLI Reference

```text
statereplay [demo] [options]          Replay a fixture against the in-memory token
statereplay devnet <spec> [options]   Rehearse a migration runbook on local Starknet Devnet nodes

Options:
      --format <format>  Report format: text, json, markdown, html (default: text)
      --json             Shorthand for --format json
      --strict           Fail on unchecked records or unused accepted differences
  -o, --output <path>    Write the report to a file instead of stdout
  -h, --help             Show this help

demo:
  -f, --fixture <path>   Fixture to replay (default: examples/demo.json)
      --broken           Simulate a migration that drops every allowance

devnet:
  -p, --plan <name>      Rehearse only this plan; repeat for several (default: all)
      --devnet <path>    starknet-devnet binary (default: $DEVNET_BIN, then PATH)
  -q, --quiet            Do not print progress to stderr
```

### Environment Variables & Exit Codes

| Variable | Purpose |
| --- | --- |
| `DEVNET_BIN` | Override path to the `starknet-devnet` executable. |
| `NO_COLOR` / `FORCE_COLOR` | Disable (`NO_COLOR=1`) or force (`FORCE_COLOR=1`) ANSI terminal colors in `text` output. |
| `FUZZ_SEEDS` | Number of random differential seeds to run in `npm run test:devnet` (default: `4`). |

| Exit Code | Meaning |
| --- | --- |
| `0` | All observed checks agree (`PASS` / `ACCEPTED` only). |
| `1` | At least one `DIFF` was found, a plan reverted, status is `NOT_CHECKED`, or a strict check failed. |
| `2` | Invalid spec/fixture input, CLI usage error, missing artifacts, or Devnet startup/RPC error. |

For CI, run `npm run rehearse -- --plan atomic --strict`. Strict mode checks each plan separately and writes counts to stderr. The report describes observed behavior, so a `PASS` report can still exit 1 for coverage gaps or stale rules. The bundled `npm run demo -- --strict` illustrates this with five skipped checks.

### Output Formats & Report Schema

| Format | Intended Use |
| --- | --- |
| `text` | Terminal output with aligned columns, ANSI colors on TTY, and concise diff summaries. |
| `markdown` | GitHub PR comments or `$GITHUB_STEP_SUMMARY`, with full Markdown escaping. |
| `html` | Self-contained HTML page (zero scripts, zero external assets, light/dark themes, phase timeline, field-level diffs, HTML-escaped). |
| `json` | Machine-readable output (`Report` for `demo`, `{status, plans: Record<string, Report>}` for `devnet`). |

`compareReplay` produces a `Report` object:

```js
{
  status: 'PASS' | 'DIFF' | 'NOT_CHECKED',
  summary: {PASS: 16, DIFF: 0, ACCEPTED: 3, NOT_CHECKED: 0},
  firstDivergence: {phase: '...', id: '...'} | null,
  notes: ['Class replaced: …', 'In flight: …', 'Storage: …'],
  unusedAcceptedDiffs: [],
  coverage: '…',
  checks: [{phase: '...', id: '...', status: 'PASS' | 'DIFF' | 'ACCEPTED' | 'NOT_CHECKED', before, after, reason?}]
}
```

---

## CI Integration

StateReplay ships with a two-job workflow in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) (`test` + `devnet`). To gate a pull request on a clean migration plan and publish HTML/Markdown reports in GitHub Actions:

```yaml
- name: Run migration rehearsal
  run: |
    npx statereplay devnet examples/token-upgrade.rehearsal.json \
      --plan atomic --quiet --format markdown >> "$GITHUB_STEP_SUMMARY"

- name: Generate HTML rehearsal artifact
  if: always()
  run: |
    npx statereplay devnet examples/token-upgrade.rehearsal.json \
      --plan atomic --quiet --format html -o rehearsal-report.html

- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: rehearsal-report
    path: rehearsal-report.html
```

---

## In-Memory Demo & Seeded Differential Testing

`npm run demo` exercises the same `compareReplay` engine against [`src/demo/token-model.mjs`](src/demo/token-model.mjs) using the fixture schema in [`schema/fixture.schema.json`](schema/fixture.schema.json) and [`examples/demo.json`](examples/demo.json).

To guarantee that the in-memory model never drifts from Cairo execution:

- **Unit property tests** verify across 25 seeded scenarios that `total_supply` is conserved and reverting calls mutate zero state.
- **Devnet differential tests** (`npm run test:devnet`) generate deterministic Mulberry32 scenarios mixing `transfer`, `approve`, and reverting `transfer_from` calls, asserting exact agreement across `balance_of`, `allowance`, `total_supply`, receipts, and events against:
  1. `TokenV1` (pre-upgrade)
  2. `TokenV2` after the `atomic` plan
  3. `TokenV2` after the `sequential` plan

Increase `FUZZ_SEEDS` to sweep more seeds (`FUZZ_SEEDS=20 npm run test:devnet`); any failing seed reproduces deterministically.

---

## Programmatic API

StateReplay exports both the chain-agnostic replay/reporting engine (`statereplay`) and Starknet/Devnet/storage primitives (`statereplay/starknet`):

```js
import {compareReplay, formatPlanReports} from 'statereplay';
import {DevnetPool, loadSpec, rehearse} from 'statereplay/starknet';

const spec = await loadSpec('examples/token-upgrade.rehearsal.json');
const pool = new DevnetPool();

try {
  const reports = await rehearse(spec, {
    pool,
    plans: ['atomic', 'sequential'],
    onProgress: console.error
  });
  console.log(formatPlanReports(reports, 'markdown'));
} finally {
  await pool.close();
}
```

### Package Exports

- **`statereplay`**: `compareReplay`, `Status`, `INITIAL_PHASE`, `RECEIPT_ID`, `COVERAGE_NOTE`, `DEFAULT_CONCURRENCY`, `formatReport`, `formatPlanReports`, `overallStatus`, `FORMATS`, `changesBetween`, `describeChange`, `ABSENT`, `InputError`, `loadFixture`, `parseFixture`, `createTokenModel`, `migrateState`, `RevertReason`, `TOKEN_READS`, `TOKEN_WRITES`, `U128_MAX`.
- **`statereplay/starknet`**: `rehearse`, `Rehearsal`, `loadSpec`, `parseSpec`, `MIGRATION_PHASE`, `CONTRACT_REF`, `CLASS_REF_PREFIX`, `DevnetPool`, `rpc`, `createStarknetAdapter`, `displayFelt`, `eventNamesFromAbi`, `revertReasonOf`, `storageAddress`, `valueSlots`, `StorageDecoder`, `MAX_KEY_COMBINATIONS`, `STORAGE_ADDRESS_BOUND`, `storageAudit`, `STORAGE_PHASE`, `contractHistory`, `FELT_PRIME`, `encodeShortString`, `parseFeltLiteral`, `toDecimal`, `toHex`.

Custom adapters passed to `compareReplay({before, after, probes, steps})` only need `read(probe)` and `execute(step)`. Both methods **must throw** on infrastructure/transport failures so a dead node is never misclassified as a revert or a match.

---

## Scope and Limits

- **Bounded equivalence, not formal verification**: A `PASS` proves that your declared storage layout, probes, and replayed steps agree. The storage audit note explicitly states how many written slots were decoded (`X/Y`).
- **Hashed map keys require known candidates**: `StorageDecoder` hashes candidate combinations up to `MAX_KEY_COMBINATIONS` (`200,000`). Keys computed dynamically inside Cairo (such as hashes or counters) must be listed in `storage.keys` or they will appear as `NOT_CHECKED` undecoded slots.
- **Single contract from fresh Devnet state**: Each spec deploys and populates one contract from scratch on local Devnet rather than forking live mainnet/testnet state.
- **Normalized receipts**: Receipt diffs compare `status`, innermost panic `reason`, and events emitted by the contract under test (filtering out fee-token transfers); gas, fees, transaction hashes, and execution traces are excluded.

---

## Development & Repository Layout

| Script | Description |
| --- | --- |
| `npm test` | Run unit and property tests (no network, no Devnet) |
| `npm run typecheck` | Type-check JSDoc-annotated `.mjs` sources with TypeScript (`strict: true`) |
| `npm run check` | Run `typecheck` and `test` together |
| `npm run test:coverage` | Run unit tests with Node's built-in coverage report |
| `npm run test:devnet` | Run integration & differential fuzzing tests on local Devnet nodes |
| `npm run rehearse` | Rehearse [`examples/token-upgrade.rehearsal.json`](examples/token-upgrade.rehearsal.json) |
| `npm run demo` | Run the in-memory fixture demo |

```text
bin/statereplay.mjs          CLI entry point
src/cli.mjs                  Command routing and option parsing
src/core/                    Chain-agnostic replay, diffing, summary, and reporting engine
  replay.mjs                   compareReplay, audits, probes, steps, acceptedDiffs
  report.mjs                   text / json / markdown formatting and escaping
  html.mjs                     Zero-script standalone HTML reporter (XSS-escaped)
  summary.mjs                  Phase summaries and grouped views
  diff.mjs                     Field-level structural diffing
  validation.mjs               InputError with exact JSON paths
  concurrency.mjs              Order-preserving bounded concurrency helper
  ansi.mjs                     TTY/NO_COLOR/FORCE_COLOR styling
src/starknet/                Starknet, Devnet, and storage audit modules
  spec.mjs                     Rehearsal spec loader & validator
  rehearsal.mjs                Deploy, devnet_dump/load, in-flight monitoring, plan runner
  storage.mjs                  sn_keccak / pedersen addressing and StorageDecoder
  storage-audit.mjs            Move / preserve / coverage slot audit
  history.mjs                  Per-block state_diff & replaced_classes scanner
  adapter.mjs                  starknet.js adapter (multicalls, normalized receipts, read reverts)
  devnet.mjs                   Loopback DevnetPool lifecycle manager
  felt.mjs                     Felt literals and Cairo short strings
src/demo/                    In-memory token mirror, fixture loader, Mulberry32 scenario fuzzer
contracts/                   Cairo TokenV1 and TokenV2 example contracts (Scarb 2.22.0)
examples/                    Bundled rehearsal spec and demo JSON fixture
schema/                      JSON Schemas (rehearsal.schema.json, fixture.schema.json)
test/                        Unit tests and test/devnet/ integration & differential tests
```

References: [Starknet Devnet Dump & Load](https://docs.swmansion.com/starknet-devnet/docs/dump-load-restart) · [Cairo Contract Storage](https://www.starknet.io/cairo-book/ch101-01-00-contract-storage.html) · [Cairo Storage Mappings](https://www.starknet.io/cairo-book/ch101-01-01-storage-mappings.html)

---

## License

Released under the [MIT License](LICENSE).
