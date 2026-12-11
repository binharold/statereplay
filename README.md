# StateReplay

A local migration rehearsal for Starknet contracts. Restore the same Devnet
snapshot on both sides, migrate one side, then compare explicit reads and
application behavior before and after replaying the same calls.

## Quick demo

Requires Node.js 22+. The in-memory fixture does not need a network.

```sh
npm test
npm run demo
npm run demo -- --broken   # intentionally exits 1
```

The broken fixture copies Alice's balance but drops her allowance for Bob.
The report catches 30 → 0 before replay and the later reverted spend.
Add `--json` to get machine-readable output.

## Run the Cairo integration

Install Scarb 2.22.0 and Starknet Devnet 0.12.0, then run:

```sh
npm ci
(cd contracts && scarb build)
npm run test:devnet
```

Set `DEVNET_BIN` to an executable path if needed. The integration launches
its own loopback-only nodes, deploys a small **ERC-20-style fixture**, snapshots
the baseline and verifies both a correct migration and a deliberate omission.
It uses Devnet's synthetic accounts only. No public RPC, wallet or credentials
are needed. The two fixture layouts are in one Cairo class to isolate the
storage change; this example does not exercise a class replacement.

## Scope

`src/replay.mjs` compares normalized application values and receipts.
Infrastructure errors abort the run rather than becoming application reverts.
The integration compares transaction success/revert and token-emitted events,
not gas, transaction hashes, or general transaction traces.

`PASS` means the supplied checks agree, not that two contracts are equivalent.
Unlisted mapping keys have unknown coverage. This is not a migrator, audit,
quantum-resistance proof, or implementation of a Starknet migration standard.

- [Devnet snapshot API](https://starknet-io.github.io/starknet-devnet/docs/dump-load-restart)
- [Cairo storage mappings](https://www.starknet.io/cairo-book/ch101-01-01-storage-mappings.html)
- [StarkWare’s migration research](https://quantum.starkware.co/roadmap?record=C1)

## JSON fixtures

Run `npm run demo -- --fixture examples/demo.json --json`. Edit the named
balances and owner/spender allowances to set the initial demo state. Amounts
are unsigned decimal strings. Supply is the sum of the listed balances.
Each probe has an id, call and args. Each step also names its caller.
Use the example for supported calls and argument order. Unknown calls,
unlisted accounts and unlisted allowance pairs produce NOT_CHECKED records.
Skipped steps make no state changes. Exit 0 means the observed checks agree,
1 means a difference or no checked observations, and 2 indicates invalid input
or a run error.
