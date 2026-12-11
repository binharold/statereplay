import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {compareReplay} from '../src/core/replay.mjs';
import {createTokenModel, migrateState} from '../src/demo/token-model.mjs';
import {FUZZ_STATE, fullStateProbes, randomSteps} from '../src/demo/random-scenario.mjs';
import {RevertReason, U128_MAX} from '../src/demo/token.mjs';

const state = {balances: {alice: '100', bob: '0'}, allowances: [{owner: 'alice', spender: 'bob', amount: '30'}]};
const ref = arg => (/^[a-z]+$/.test(arg) ? `@${arg}` : arg);
const read = (token, call, ...args) => token.read({id: call, call, args: args.map(ref)});
const run = (token, caller, call, ...args) => token.execute({id: call, caller, call, args: args.map(ref)});

test('transfer_from spends the allowance and emits Transfer', async () => {
  const token = createTokenModel(state);
  assert.deepEqual(await run(token, 'bob', 'transfer_from', 'alice', 'bob', '10'),
    {status: 'OK', events: [{name: 'Transfer', keys: ['alice', 'bob'], data: ['10']}]});
  assert.equal(await read(token, 'allowance', 'alice', 'bob'), '20');
  assert.equal(await read(token, 'balance_of', 'bob'), '10');
  assert.equal(await read(token, 'total_supply'), '100');
});

test('approve overwrites the allowance and emits Approval', async () => {
  const token = createTokenModel(state);
  assert.deepEqual(await run(token, 'alice', 'approve', 'bob', '5'),
    {status: 'OK', events: [{name: 'Approval', keys: ['alice', 'bob'], data: ['5']}]});
  assert.equal(await read(token, 'allowance', 'alice', 'bob'), '5');
});

test('reverts carry the contract reason and leave state untouched', async () => {
  const token = createTokenModel(state);
  assert.deepEqual(await run(token, 'bob', 'transfer_from', 'alice', 'bob', '31'),
    {status: 'REVERT', reason: RevertReason.ALLOWANCE, events: []});
  assert.equal((await run(token, 'bob', 'transfer', 'alice', '1')).reason, RevertReason.BALANCE);
  assert.equal(await read(token, 'allowance', 'alice', 'bob'), '30');
  assert.equal(await read(token, 'balance_of', 'alice'), '100');
});

test('the allowance check comes before the balance check, like the contract', async () => {
  const token = createTokenModel({...state, balances: {alice: '5', bob: '0'}});
  assert.equal((await run(token, 'bob', 'transfer_from', 'alice', 'bob', '31')).reason, RevertReason.ALLOWANCE);
  assert.equal((await run(token, 'bob', 'transfer_from', 'alice', 'bob', '10')).reason, RevertReason.BALANCE);
});

test('a u128 overflow reverts without spending the allowance', async () => {
  // Unreachable from a validated fixture (the supply fits in u128); this guards the model itself.
  const token = createTokenModel({
    balances: {alice: '1', bob: U128_MAX.toString()},
    allowances: [{owner: 'alice', spender: 'bob', amount: '1'}]
  });
  assert.equal((await run(token, 'bob', 'transfer_from', 'alice', 'bob', '1')).reason, RevertReason.OVERFLOW);
  assert.equal(await read(token, 'allowance', 'alice', 'bob'), '1');
  assert.equal(await read(token, 'balance_of', 'alice'), '1');
});

test('a self-transfer keeps the balance', async () => {
  const token = createTokenModel(state);
  assert.equal((await run(token, 'alice', 'transfer', 'alice', '40')).status, 'OK');
  assert.equal(await read(token, 'balance_of', 'alice'), '100');
});

test('unknown calls are infrastructure errors, not reverts', async () => {
  const token = createTokenModel(state);
  await assert.rejects(read(token, 'name'), /Unknown read: name/);
  await assert.rejects(run(token, 'alice', 'mint', '1'), /Unknown step: mint/);
  await assert.rejects(token.execute({id: 'm', caller: 'alice', calls: []}), /does not support multicall steps \(m\)/);
});

test('migrateState copies the state and can drop allowances without mutating its input', () => {
  const snapshot = structuredClone(state);
  assert.deepEqual(migrateState(state), state);
  assert.deepEqual(migrateState(state, {dropAllowances: true}).allowances, [{owner: 'alice', spender: 'bob', amount: '0'}]);
  assert.deepEqual(migrateState({balances: {alice: '1'}}), {balances: {alice: '1'}, allowances: []});
  assert.deepEqual(state, snapshot);
});

describe('random scenarios', () => {
  const accounts = Object.keys(FUZZ_STATE.balances);
  const probes = fullStateProbes(accounts);
  const snapshot = async token => Promise.all(probes.map(probe => token.read(probe)));

  test('are reproducible from their seed', () => {
    assert.deepEqual(randomSteps({seed: 7}), randomSteps({seed: 7}));
    assert.notDeepEqual(randomSteps({seed: 7}), randomSteps({seed: 8}));
    assert.equal(randomSteps({seed: 1, length: 5}).length, 5);
  });

  test('cover successes and every reachable revert reason', async () => {
    const outcomes = new Set();
    for (let seed = 0; seed < 20; seed++) {
      const token = createTokenModel(FUZZ_STATE);
      for (const step of randomSteps({seed})) {
        const receipt = await token.execute(step);
        outcomes.add(receipt.status === 'OK' ? 'OK' : receipt.reason);
      }
    }
    assert.deepEqual([...outcomes].sort(), ['ALLOWANCE', 'BALANCE', 'OK']);
  });

  for (let seed = 0; seed < 25; seed++) {
    test(`seed ${seed}: supply is conserved and reverts change nothing`, async () => {
      const token = createTokenModel(FUZZ_STATE);
      for (const step of randomSteps({seed, length: 30})) {
        const before = await snapshot(token);
        const receipt = await token.execute(step);
        const after = await snapshot(token);
        if (receipt.status === 'REVERT') assert.deepEqual(after, before, `${step.id} reverted but changed state`);
        const balances = after.slice(0, accounts.length).reduce((sum, value) => sum + BigInt(value), 0n);
        assert.equal(balances.toString(), after.at(-1), `${step.id}: balances no longer add up to the supply`);
      }
    });
  }

  test('a faithful migration replays every scenario identically', async () => {
    for (let seed = 0; seed < 10; seed++) {
      const report = await compareReplay({
        before: createTokenModel(FUZZ_STATE),
        after: createTokenModel(migrateState(FUZZ_STATE)),
        probes,
        steps: randomSteps({seed})
      });
      assert.equal(report.status, 'PASS', `seed ${seed}`);
    }
  });
});
