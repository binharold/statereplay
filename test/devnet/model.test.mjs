// Differential test: the in-memory token model against the Cairo contracts on Devnet,
// before (TokenV1) and after (TokenV2) the migration. If the model drifts from Cairo,
// every in-memory rehearsal would be wrong, so this guards the demo's credibility.
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import {Status, compareReplay} from '../../src/core/replay.mjs';
import {loadFixture} from '../../src/demo/fixture.mjs';
import {FUZZ_STATE, fullStateProbes, randomSteps} from '../../src/demo/random-scenario.mjs';
import {createTokenModel} from '../../src/demo/token-model.mjs';
import {DevnetPool} from '../../src/starknet/devnet.mjs';
import {Rehearsal} from '../../src/starknet/rehearsal.mjs';
import {loadSpec} from '../../src/starknet/spec.mjs';

const SEEDS = Number(process.env.FUZZ_SEEDS ?? 4);
const STEPS = 15;

const spec = await loadSpec(new URL('../../examples/token-upgrade.rehearsal.json', import.meta.url));
const fixture = await loadFixture(new URL('../../examples/demo.json', import.meta.url));
const probes = fullStateProbes(Object.keys(FUZZ_STATE.balances));
const pool = new DevnetPool();
/** @type {Rehearsal} */
let rehearsal;

before(async () => { rehearsal = await Rehearsal.prepare(spec, {pool}); });
after(() => pool.close());

/**
 * Restores the baseline, optionally runs a migration plan, and hands the contract's
 * adapter to `fn`. The node is stopped afterwards.
 */
async function onContract(plan, fn) {
  const node = await rehearsal.restore();
  try {
    const contract = rehearsal.adapter(node);
    for (const call of plan ? spec.plans[plan] : []) {
      assert.equal((await contract.execute(call)).status, 'OK', `${plan}: ${call.id}`);
    }
    return await fn(contract);
  } finally {
    await node.stop();
  }
}

test('the example spec builds the same state the fuzzer assumes', () => {
  assert.deepEqual(spec.deploy.constructor, ['@alice', FUZZ_STATE.balances.alice]);
  const [{owner, spender, amount}] = FUZZ_STATE.allowances;
  assert.deepEqual(spec.setup.map(({caller, call, args}) => ({caller, call, args})),
    [{caller: owner, call: 'approve', args: [`@${spender}`, amount]}]);
  assert.deepEqual(fixture.balances, FUZZ_STATE.balances);
});

for (const plan of [null, 'atomic', 'sequential']) {
  describe(plan ? `TokenV2 after the ${plan} plan` : 'TokenV1', () => {
    test('matches the model on the demo fixture', () => onContract(plan, async contract => {
      const report = await compareReplay({...fixture, before: createTokenModel(fixture), after: contract});
      assert.equal(report.status, Status.PASS);
      assert.equal(report.summary.DIFF, 0);
    }));

    for (let seed = 1; seed <= SEEDS; seed++) {
      test(`matches the model on random scenario ${seed}`, () => onContract(plan, async contract => {
        const report = await compareReplay({
          before: createTokenModel(FUZZ_STATE),
          after: contract,
          probes,
          steps: randomSteps({seed, length: STEPS})
        });
        const diff = report.checks.find(check => check.status === Status.DIFF);
        assert.equal(diff, undefined, `seed ${seed} diverged: ${JSON.stringify(diff)}`);
        assert.equal(report.status, Status.PASS);
      }));
    }
  });
}
