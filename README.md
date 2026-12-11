# StateReplay

**Rehearse a Starknet contract migration on local Devnet nodes before you run it
on mainnet.** StateReplay deploys your contract, builds its pre-migration
state and snapshots it. Then, for every migration runbook you want to compare,
it:

1. restores the snapshot into two fresh nodes and runs the runbook's
   transactions on one of them;
2. **watches the migration in flight**: between transactions it reads your
   probes on both nodes, because users can read and transact in every block;
3. **audits storage slot by slot**: every entry the migration had to move must
   arrive intact, every other variable must keep its value, and every slot it
   cannot decode is reported instead of ignored;
4. reads the probes again, replays the same user transactions on both nodes,
   and compares receipts, events, revert reasons and state after every step.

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

(Output shortened. On a terminal it is colored, and `--format html` renders the
same reports as a standalone page.)

The example token moves its data from `balances`/`allowances` to
`ledger`/`approvals` when it is upgraded with `replace_class_syscall`. Each of
its four runbooks shows something different:

| Plan | What it does | What StateReplay finds |
| --- | --- | --- |
| `atomic` | Upgrade and both migrations in **one multicall transaction** | Nothing wrong. The new `version()` getter is an accepted difference. |
| `sequential` | The same three calls as **separate transactions** | For one block, users see Alice's balance as 0. The final state is still correct, which is why only the in-flight reads catch it. |
| `forgets-allowances` | Never calls `migrate_allowances` | **No probe reads an allowance**, yet the storage audit catches the lost entry before any user transaction runs. The replay then shows Bob's `transfer_from` reverting with `ALLOWANCE`. |
| `wrong-admin` | Bob tries to upgrade | The upgrade reverts with `ADMIN`, and the plan stops there. |

## Quick start

Requires Node.js 22+.

```sh
npm ci
npm test               # unit tests: no network, no Devnet
npm run demo           # in-memory demo, exits 0
npm run demo -- --broken
```

To rehearse on Devnet, install [Scarb](https://docs.swmansion.com/scarb/) 2.22
and [starknet-devnet](https://github.com/0xSpaceShard/starknet-devnet) 0.12,
then build the example contracts:

```sh
(cd contracts && scarb build)
npm run rehearse                                    # every plan, as text
npm run rehearse -- --format html -o report.html    # the same as a web page
npm run test:devnet                                 # integration and differential tests
```

Nodes listen on loopback only, use Devnet's predeployed accounts and a fixed
seed, and are stopped when the run ends. No RPC provider, wallet or credential
is involved.

## How it works

```text
             ┌──────── declare classes, deploy, run setup ────────┐
             │                 (one seed node)                     │
             └──────────────── devnet_dump snapshot ───────────────┘
                                       │
                ┌──────────────────────┴──────────────────────┐   one pair per plan,
          baseline node                                 migrated node   two plans at a time
                │                                             │
                │                                       transaction #1 ─── migration phase
             probes ─────────────── compare ─────────────── probes ──── after #1 … (in flight)
                │                                       transaction #2
                ⋮                                             ⋮
                │   storage diffs of every block (getStateUpdate) ──── storage phase
                │                                             │
             probes ─────────────── compare ─────────────── probes ──── after-migration
                │                                             │
          replay step 1 ─────── compare receipts ─────── replay step 1
             probes ─────────────── compare ─────────────── probes ──── one phase per step
                ⋮                                             ⋮
```

### In-flight reads

On Starknet a runbook split over several transactions leaves blocks in which
the contract is half migrated, and anyone can read or transact against it in
those blocks. After every plan transaction but the last, StateReplay reads the
probes on both nodes in a phase named after that transaction, such as
`after #1 upgrade`. Any difference fails the plan unless it is accepted. There
are two usual fixes:

- run the plan as one multicall transaction (`"calls": [...]`), which Starknet
  accounts execute atomically;
- pause the contract while the plan runs, and accept the in-flight differences
  with a reason that says so.

### The storage audit

Getters only show what someone thought to probe. The storage audit reads what
the contract actually wrote. Devnet's per-block state updates list every slot
that changed: the baseline's writes up to the snapshot, and the migration's
writes after it. StateReplay recomputes Cairo's storage addresses:

```text
variable           sn_keccak(name)
map[k1][k2]        pedersen(pedersen(sn_keccak(name), k1), k2)   mod 2^251 − 256
```

It does this for every declared variable and every combination of candidate
keys, then decodes each written slot back to `variable[keys]`. The candidate
keys are the accounts, the contract, zero, every argument the deployment,
setup and plan used, and any extra `storage.keys`. With the slots decoded:

| Rule | Check id | Fails when |
| --- | --- | --- |
| **Move** `from → to` | `allowances[alice,bob] → approvals[alice,bob]` | A non-zero `from[k]` before the migration ≠ `to[k]` after it. Also covers entries the migration wrote into `to` with no source. |
| **Preserve** | `admin`, `supply` | Any variable outside every move changed. Also covers new slots the migration wrote. |
| **Coverage** | `undecoded slots written by migration` | A written slot matches no declared variable and key. It is reported as `NOT_CHECKED` with sample addresses, never silently ignored. |

Values wider than one felt (`u256`, structs) are declared with `slots` and
compared as arrays.

## Rehearsal specs

A spec is a JSON runbook validated against
[`schema/rehearsal.schema.json`](schema/rehearsal.schema.json). The bundled
example is [`examples/token-upgrade.rehearsal.json`](examples/token-upgrade.rehearsal.json).

```jsonc
{
  "$schema": "../schema/rehearsal.schema.json",
  "accounts": ["alice", "bob", "carol"],            // bound to predeployed accounts, in order
  "contracts": {                                    // Scarb artifact prefixes, relative to this file
    "TokenV1": "../contracts/target/dev/replay_fixture_TokenV1",
    "TokenV2": "../contracts/target/dev/replay_fixture_TokenV2"
  },
  "deploy": {"contract": "TokenV1", "caller": "alice", "constructor": ["@alice", "100"]},
  "setup": [{"caller": "alice", "call": "approve", "args": ["@bob", "30"]}],
  "plans": {
    "atomic": [                                     // one multicall transaction
      {"caller": "alice", "calls": [
        {"call": "upgrade", "args": ["$class:TokenV2"]},
        {"call": "migrate_balances", "args": ["3", "@alice", "@bob", "@carol"]},
        {"call": "migrate_allowances", "args": ["1", "@alice", "@bob"]}
      ]}
    ],
    "sequential": [                                 // three transactions
      {"caller": "alice", "call": "upgrade", "args": ["$class:TokenV2"]},
      {"caller": "alice", "call": "migrate_balances", "args": ["3", "@alice", "@bob", "@carol"]},
      {"caller": "alice", "call": "migrate_allowances", "args": ["1", "@alice", "@bob"]}
    ]
  },
  "probes": [
    {"id": "balance(alice)", "call": "balance_of", "args": ["@alice"]},
    {"id": "version()", "call": "version"}
  ],
  "steps": [{"id": "spend", "caller": "bob", "call": "transfer_from", "args": ["@alice", "@carol", "10"]}],
  "storage": {
    "variables": {"admin": 0, "supply": 0, "balances": 1, "allowances": 2, "ledger": 1, "approvals": 2},
    "moves": [{"from": "balances", "to": "ledger"}, {"from": "allowances", "to": "approvals"}]
  },
  "acceptedDiffs": [{"id": "version()", "reason": "TokenV2 adds version()"}]
}
```

**Arguments** are calldata felts, written as strings, because JSON numbers lose
precision. Each one is one of:

| Form | Meaning |
| --- | --- |
| `30`, `0x1e` | A felt in decimal or hex |
| `'ADMIN'` | A Cairo short string (up to 31 ASCII characters) |
| `@alice` | An account's address |
| `$contract` | The deployed contract's address (not allowed in the constructor) |
| `$class:TokenV2` | A declared class hash |

Arrays and `Span`s are serialized the Cairo way, with the length first
(`"3", "@alice", "@bob", "@carol"`), and a `u256` takes two felts, low then high.

**Transactions** in `setup`, `plans` and `steps` are either one call,
`{"caller", "call", "args"}`, or a multicall, `{"caller", "calls": [{"call", "args"}, ...]}`.
The calls of a multicall succeed or revert together.

**Plans** run in order and stop at the first revert. Each transaction is a
`migration` check that expects `OK`, with an id such as `#1 upgrade` or
`#1 upgrade + migrate_balances`. Between transactions the probes are read in
flight (see above). Setup transactions must all succeed.

**Probes** are reads compared after the migration and after every step. A probe
written as `{"id": "...", "skip": "reason"}` is a known gap: it is reported as
`NOT_CHECKED` with that reason. A read the contract rejects is a value, not an
error: a getter the new class removed reads `REVERT: entrypoint not found`, and
a panicking getter reads `REVERT: <panic message>`. Either one shows up as a
difference instead of aborting the run. **Steps** are user transactions replayed on both
nodes. Their receipt, meaning status, revert reason and the contract's own
events named from the ABI, is compared before the probes are read again.

**`storage.variables`** maps each storage variable to its number of map keys
(`0` for a plain variable, `2` for `Map<(A, B), V>`), or to
`{"keys": 1, "slots": 2}` for a wide value. Declare the variables of every
version. **`storage.moves`** pairs the variables the migration must carry over.

**`acceptedDiffs`** lists differences a migration is meant to introduce. They
are reported as `ACCEPTED` and do not fail the run:

```json
"acceptedDiffs": [
  {"phase": "storage", "id": "admin", "reason": "the upgrade hands admin to the multisig"},
  {"phase": "after #1 upgrade", "id": "balance(alice)", "reason": "the token is paused during the migration"},
  {"id": "version()", "reason": "v2 adds version()"},
  {"phase": "spend", "id": "receipt", "reason": "v2 emits an extra event"}
]
```

An entry without `phase` applies to every phase, and an entry with a phase wins
over one without. The validator knows every phase a spec can produce, in-flight
ones included, so a misspelled phase is an error rather than a silent no-op. An entry that never matches a difference is printed as a
warning, because it is probably stale.

Every validation error points to the exact place in the file, for example
`Invalid rehearsal spec at plans.atomic[0].calls[0].args[0]: expected $class: followed by a name from contracts`.

## CLI

```text
statereplay [demo] [options]          Replay a fixture against the in-memory token
statereplay devnet <spec> [options]   Rehearse a migration runbook on local Starknet Devnet nodes

      --format <format>  text, json, markdown or html (default: text)
      --json             Shorthand for --format json
  -o, --output <path>    Write the report to a file instead of stdout
  -p, --plan <name>      devnet: rehearse only this plan; repeat for several
      --devnet <path>    devnet: starknet-devnet binary (default: $DEVNET_BIN, then PATH)
  -q, --quiet            devnet: no progress on stderr
  -f, --fixture <path>   demo: fixture to replay (default: examples/demo.json)
      --broken           demo: simulate a migration that drops every allowance
```

| Exit code | Meaning |
| --- | --- |
| 0 | Every observed check agrees, accepted diffs included |
| 1 | A difference was found, a plan failed, or nothing could be checked |
| 2 | Invalid input or a run error, such as a node failing to start |

| Format | Use |
| --- | --- |
| `text` | The terminal. It is colored on a TTY; `NO_COLOR=1` turns colors off and `FORCE_COLOR=1` forces them on. |
| `markdown` | A pull-request comment or `$GITHUB_STEP_SUMMARY` |
| `html` | A standalone page with no scripts or external assets, in light and dark themes, with a phase timeline, field-level changes and every check. CI uploads it as an artifact. |
| `json` | Tools. With `devnet` it prints `{status, plans: {name: report}}`. |

Text from the spec and from the contract is escaped in Markdown and HTML, so it
cannot inject markup. Progress goes to stderr with elapsed times; `-q` silences it.

## Reports

```js
{
  status: 'PASS' | 'DIFF' | 'NOT_CHECKED',  // NOT_CHECKED when nothing was observed: never a silent PASS
  summary: {PASS, DIFF, ACCEPTED, NOT_CHECKED},
  firstDivergence: {phase, id} | null,      // where the two sides first split
  notes: ['Class replaced: …', 'In flight: …', 'Storage: …'],
  unusedAcceptedDiffs: [...],
  coverage: '…',                            // what the checks did not cover
  checks: [{phase, id, status, before, after, reason?}, ...]
}
```

The phases run in this order: `migration`, one `after #n …` phase per plan
transaction but the last, `storage`, `after-migration`, then one phase per step.
Each step phase starts with its `receipt` check. The human-readable formats show
only the changed fields of a receipt, and they group an accepted difference or a
gap that repeats across phases into a single line.

## The in-memory demo and differential testing

`npm run demo` runs the same engine against `src/demo/token-model.mjs`, an
in-memory mirror of the Cairo token, using the fixture format in
[`schema/fixture.schema.json`](schema/fixture.schema.json). It needs no
toolchain, so it is useful to try the engine and the report formats.

A mirror only helps while it stays faithful, so `npm run test:devnet` checks it
against the contracts. Seeded random scenarios mix transfers, approvals and
over-limit spends that revert with `ALLOWANCE` or `BALANCE`. Each scenario
reads every balance, every allowance pair and the supply after every step, and
runs three times: against TokenV1, against TokenV2 after the `atomic` plan, and
against TokenV2 after the `sequential` plan. All three must match the model on
every check. Set `FUZZ_SEEDS` to run more seeds. A failing
seed reproduces exactly.

The unit tests add property tests on the model: supply is conserved, and a
revert changes no state.

## Library use

```js
import {compareReplay, formatPlanReports} from 'statereplay';
import {DevnetPool, loadSpec, rehearse} from 'statereplay/starknet';

const spec = await loadSpec('migration.rehearsal.json');
const pool = new DevnetPool();
try {
  const reports = await rehearse(spec, {pool, plans: ['atomic'], onProgress: console.error});
  console.log(formatPlanReports(reports, 'markdown'));
} finally {
  await pool.close();
}
```

The building blocks are exported too:

- `Rehearsal.prepare` / `restore` / `adapter` give you a snapshot-backed node
  for your own checks.
- `storageAddress`, `StorageDecoder` and `storageAudit` work on any contract.
- `contractHistory` reads per-block storage diffs and class replacements.
- `createStarknetAdapter` normalizes reads and receipts for any contract.
- `formatReport` and `formatPlanReports` render `text`, `markdown`, `html` and
  `json`.

`compareReplay` accepts any object with `read(probe)` and `execute(step)`. Both
must **throw** on infrastructure errors, so a dead node is never mistaken for a
revert or a match.

## Scope and limits

- A `PASS` means the checks you declared agree. It does not prove that two
  contracts are equivalent. The storage audit narrows the gap, and its note says
  exactly how much of the written storage it could decode.
- A map entry can only be decoded if its keys are among the candidates. Keys
  derived inside the contract, such as hashes or counters, need `storage.keys`,
  or they show up as undecoded slots.
- One contract under test per spec. State is built from scratch on Devnet, not
  forked from a live network.
- Receipts compare status, the innermost panic message and the contract's own
  events. They do not compare gas, fees, hashes or full traces.

References: [Devnet dump and load](https://docs.swmansion.com/starknet-devnet/docs/dump-load-restart),
[Cairo contract storage](https://www.starknet.io/cairo-book/ch101-01-00-contract-storage.html),
[storage mappings](https://www.starknet.io/cairo-book/ch101-01-01-storage-mappings.html).

## Development

| Command | What it does |
| --- | --- |
| `npm test` | Unit tests: no network, no Devnet |
| `npm run typecheck` | Type-checks the JSDoc-annotated sources with TypeScript |
| `npm run check` | Both of the above |
| `npm run test:coverage` | Unit tests with a coverage report |
| `npm run test:devnet` | Integration and differential tests on real Devnet nodes |
| `npm run rehearse` | The example rehearsal |

CI runs the unit tests, type check and demo in one job. A second job installs
Scarb and Devnet, checks `scarb fmt`, builds the contracts and runs the Devnet
tests. It then writes the rehearsal report to the job summary and uploads the
HTML report as an artifact.

```text
bin/statereplay.mjs          CLI entry point
src/cli.mjs                  Commands and option parsing
src/core/                    Engine, independent of Starknet
  replay.mjs                   compareReplay: audits, probes, steps, accepted diffs
  report.mjs                   text / json / markdown rendering, plan reports
  html.mjs                     Standalone HTML report (escaped by construction)
  summary.mjs                  Grouped views shared by the formats
  ansi.mjs                     Terminal colors (NO_COLOR / FORCE_COLOR)
  diff.mjs                     Field-level change descriptions
  validation.mjs               Input errors with exact paths, shared validators
  concurrency.mjs              Bounded, order-preserving parallel map
src/starknet/                Starknet support
  spec.mjs                     Rehearsal spec validation
  rehearsal.mjs                Deploy, snapshot, restore, migrate (in-flight reads), compare
  storage.mjs                  Storage addresses and slot decoding
  storage-audit.mjs            Move / preserve / coverage audit
  history.mjs                  Per-block storage diffs and class replacements
  adapter.mjs                  starknet.js adapter: multicalls, receipts, read reverts
  devnet.mjs                   Loopback Devnet node pool
  felt.mjs                     Felt literals and short strings
src/demo/                    In-memory token, fixtures and random scenarios
contracts/                   TokenV1 and TokenV2 (Cairo), the example migration
examples/                    Rehearsal spec and demo fixture
schema/                      JSON Schemas for both formats
test/                        Unit tests; test/devnet/ needs Devnet
```
