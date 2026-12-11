import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {describe, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {InputError} from '../src/core/validation.mjs';
import {loadSpec, parseSpec} from '../src/starknet/spec.mjs';

const EXAMPLE = new URL('../examples/token-upgrade.rehearsal.json', import.meta.url);
const example = JSON.parse(await readFile(EXAMPLE, 'utf8'));
const valid = () => structuredClone(example);

function assertInvalid(data, path, detail) {
  assert.throws(() => parseSpec(data), error => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error}`);
    assert.equal(error.path, path);
    assert.match(error.message, detail);
    assert.match(error.message, /^Invalid rehearsal spec at /);
    return true;
  });
}

describe('loadSpec', () => {
  test('reads the bundled example and resolves artifacts next to the spec', async () => {
    const spec = await loadSpec(EXAMPLE);
    const examples = fileURLToPath(new URL('../examples/', import.meta.url));
    assert.equal(spec.contracts.TokenV2, resolve(examples, '../contracts/target/dev/replay_fixture_TokenV2'));
    assert.deepEqual(spec.accounts, ['alice', 'bob', 'carol']);
    assert.deepEqual(Object.keys(spec.plans), ['atomic', 'sequential', 'forgets-allowances', 'wrong-admin']);
    assert.deepEqual(spec.plans.sequential.map(call => call.id), ['#1 upgrade', '#2 migrate_balances', '#3 migrate_allowances']);
    assert.deepEqual(spec.plans.atomic, [{
      id: '#1 upgrade + migrate_balances + migrate_allowances',
      caller: 'alice',
      calls: [
        {call: 'upgrade', args: ['$class:TokenV2']},
        {call: 'migrate_balances', args: ['3', '@alice', '@bob', '@carol']},
        {call: 'migrate_allowances', args: ['1', '@alice', '@bob']}
      ]
    }]);
    assert.deepEqual(spec.setup, [{id: '#1 approve', caller: 'alice', call: 'approve', args: ['@bob', '30']}]);
    assert.deepEqual(spec.storage.layout.allowances, {keys: 2, slots: 1});
    assert.deepEqual(spec.storage.keys, []);
  });

  test('reports invalid JSON with its path', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'statereplay-spec-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const file = join(dir, 'spec.json');
    await writeFile(file, '{');
    await assert.rejects(loadSpec(file), {name: 'InputError', path: '$'});
  });
});

describe('parseSpec accepts', () => {
  test('every argument form', () => {
    const data = valid();
    data.steps[0].args = ['@alice', '$contract', '$class:TokenV1', '0x1e', "'ADMIN'", '30'];
    assert.deepEqual(parseSpec(data).steps[0].args, data.steps[0].args, 'arguments stay symbolic until a node resolves them');
  });

  test('a spec without storage, setup or steps, and with gaps', () => {
    const data = valid();
    delete data.storage;
    delete data.setup;
    delete data.steps;
    data.probes.push({id: 'name()', skip: 'returns a ByteArray'});
    const spec = parseSpec(data);
    assert.equal(spec.storage, null);
    assert.deepEqual([spec.setup, spec.steps], [[], []]);
    assert.deepEqual(spec.probes.at(-1), {id: 'name()', skip: 'returns a ByteArray'});
  });

  test('variables with several slots and extra candidate keys', () => {
    const data = valid();
    data.storage.variables.big = {keys: 1, slots: 2};
    data.storage.variables.bigger = {keys: 1, slots: 2};
    data.storage.moves.push({from: 'big', to: 'bigger'});
    data.storage.keys = ['7', '@carol'];
    const {storage} = parseSpec(data);
    assert.deepEqual(storage.layout.big, {keys: 1, slots: 2});
    assert.deepEqual(storage.keys, ['7', '@carol']);
  });

  test('multicall steps, and calls without args', () => {
    const data = valid();
    data.steps.push({id: 'batch', caller: 'alice', calls: [{call: 'total_supply'}, {call: 'transfer', args: ['@bob', '1']}]});
    assert.deepEqual(parseSpec(data).steps.at(-1), {
      id: 'batch', caller: 'alice', calls: [{call: 'total_supply', args: []}, {call: 'transfer', args: ['@bob', '1']}]
    });
  });

  test('accepted diffs between plan transactions, and in the migration and storage phases', () => {
    const data = valid();
    data.acceptedDiffs = [
      {phase: 'after #1 upgrade', id: 'balance(alice)', reason: 'the contract is paused meanwhile'},
      {phase: 'storage', id: 'admin', reason: 'admin rotates during the upgrade'},
      {phase: 'migration', id: '#1 upgrade', reason: 'expected'},
      {id: 'total_supply()', reason: 'rebased'}
    ];
    assert.equal(parseSpec(data).acceptedDiffs.length, 4);
  });
});

describe('parseSpec rejects', () => {
  const cases = [
    ['a non-object', () => [], '$', /expected a JSON object/],
    ['an unknown key', d => { d.plan = {}; }, 'plan', /unknown key/],
    ['no accounts', d => { d.accounts = []; }, 'accounts', /non-empty array/],
    ['too many accounts', d => { d.accounts = Array.from({length: 11}, (_, i) => `a${i}`); }, 'accounts', /at most 10/],
    ['a duplicate account', d => { d.accounts.push('alice'); }, 'accounts', /duplicate/],
    ['a bad account name', d => { d.accounts[1] = '@bob'; }, 'accounts[1]', /account name/],
    ['no contracts', d => { d.contracts = {}; }, 'contracts', /contract name/],
    ['a bad contract name', d => { d.contracts['Token-V3'] = 'x'; }, 'contracts.Token-V3', /identifiers/],
    ['an unknown deploy contract', d => { d.deploy.contract = 'TokenV3'; }, 'deploy.contract', /from contracts/],
    ['an unknown deployer', d => { d.deploy.caller = 'dave'; }, 'deploy.caller', /from accounts/],
    ['$contract in the constructor', d => { d.deploy.constructor = ['$contract']; }, 'deploy.constructor[0]', /does not exist yet/],
    ['an unknown account reference', d => { d.setup[0].args[0] = '@dave'; }, 'setup[0].args[0]', /unknown account "dave"/],
    ['an unknown class', d => { d.plans.sequential[0].args = ['$class:TokenV3']; }, 'plans.sequential[0].args[0]', /\$class:/],
    ['an unknown class in a multicall', d => { d.plans.atomic[0].calls[0].args = ['$class:X']; }, 'plans.atomic[0].calls[0].args[0]', /\$class:/],
    ['an empty multicall', d => { d.plans.atomic[0].calls = []; }, 'plans.atomic[0].calls', /1 to 32 calls/],
    ['a multicall with call', d => { d.plans.atomic[0].call = 'upgrade'; }, 'plans.atomic[0].call', /unknown key/],
    ['a multicall entry with a caller', d => { d.plans.atomic[0].calls[1].caller = 'bob'; }, 'plans.atomic[0].calls[1].caller', /unknown key/],
    ['a non-object multicall entry', d => { d.plans.atomic[0].calls[1] = 'upgrade'; }, 'plans.atomic[0].calls[1]', /expected \{call, args\}/],
    ['an in-flight step id', d => { d.steps[0].id = 'after #1 upgrade'; }, 'steps[0].id', /"after #" are reserved/],
    ['an unknown in-flight phase', d => { d.acceptedDiffs = [{phase: 'after #3 migrate_allowances', id: 'version()', reason: 'x'}]; }, 'acceptedDiffs[0].phase', /expected one of: after #1 upgrade, after #2 migrate_balances, after-migration/],
    ['a number argument', d => { d.steps[0].args[2] = 10; }, 'steps[0].args[2]', /numbers lose precision/],
    ['a felt out of range', d => { d.probes[0].args = [(2n ** 252n).toString()]; }, 'probes[0].args[0]', /expected a felt/],
    ['a bare account name', d => { d.probes[0].args = ['alice']; }, 'probes[0].args[0]', /@account/],
    ['an unknown setup key', d => { d.setup[0].id = 'x'; }, 'setup[0].id', /unknown key/],
    ['a bad entrypoint', d => { d.setup[0].call = 'transfer from'; }, 'setup[0].call', /entrypoint/],
    ['an unknown caller', d => { d.plans.sequential[0].caller = 'eve'; }, 'plans.sequential[0].caller', /from accounts/],
    ['a non-object plan entry', d => { d.plans.sequential[0] = 'upgrade'; }, 'plans.sequential[0]', /expected \{caller, call, args\}/],
    ['no plans', d => { d.plans = {}; }, 'plans', /plan name/],
    ['an empty plan', d => { d.plans.empty = []; }, 'plans.empty', /at least one call/],
    ['a non-array plan', d => { d.plans.odd = {}; }, 'plans.odd', /expected an array/],
    ['a reserved step id', d => { d.steps[0].id = 'storage'; }, 'steps[0].id', /reserved/],
    ['the migration step id', d => { d.steps[0].id = 'migration'; }, 'steps[0].id', /reserved/],
    ['a duplicate probe id', d => { d.probes.push({...d.probes[0]}); }, 'probes[4].id', /duplicate id/],
    ['a gap with a call', d => { d.probes[0] = {id: 'x', skip: 'gap', call: 'f'}; }, 'probes[0].call', /unknown key/],
    ['an unknown variable shape', d => { d.storage.variables.admin = 'felt'; }, 'storage.variables.admin', /key count/],
    ['too many keys', d => { d.storage.variables.deep = 4; }, 'storage.variables.deep', /from 0 to 3/],
    ['too many slots', d => { d.storage.variables.huge = {keys: 0, slots: 17}; }, 'storage.variables.huge', /from 1 to 16/],
    ['a bad shape key', d => { d.storage.variables.x = {keys: 0, size: 1}; }, 'storage.variables.x.size', /unknown key/],
    ['a move from an unknown variable', d => { d.storage.moves[0].from = 'balance'; }, 'storage.moves[0].from', /storage\.variables/],
    ['a variable in two moves', d => { d.storage.moves[1].to = 'ledger'; }, 'storage.moves[1].to', /already takes part/],
    ['a move between different shapes', d => { d.storage.moves[1] = {from: 'allowances', to: 'admin'}; }, 'storage.moves[1]', /same key and slot counts/],
    ['a bad candidate key', d => { d.storage.keys = ['x']; }, 'storage.keys[0]', /expected a felt/],
    ['a storage acceptance without storage', d => { delete d.storage; d.acceptedDiffs = [{phase: 'storage', id: 'admin', reason: 'x'}]; }, 'acceptedDiffs[0].phase', /expected one of/],
    ['an acceptance for an unknown probe', d => { d.acceptedDiffs = [{id: 'nope', reason: 'x'}]; }, 'acceptedDiffs[0].id', /probe id/]
  ];
  for (const [name, mutate, path, detail] of cases) {
    test(name, () => {
      const data = valid();
      assertInvalid(mutate(data) ?? data, path, detail);
    });
  }
});

test('the JSON Schema agrees with the validator on top-level and required keys', async () => {
  const schema = JSON.parse(await readFile(new URL('../schema/rehearsal.schema.json', import.meta.url), 'utf8'));
  for (const key of Object.keys(schema.properties)) {
    const data = valid();
    if (!(key in data)) data[key] = key === '$schema' ? 'x' : key === 'storage' ? example.storage : [];
    assert.doesNotThrow(() => parseSpec(data), `schema key ${key} is rejected by the validator`);
  }
  for (const key of schema.required) {
    const data = valid();
    delete data[key];
    assert.throws(() => parseSpec(data), InputError, `${key} is required by the schema but optional in the validator`);
  }
  for (const key of Object.keys(example).filter(key => !schema.required.includes(key))) {
    const data = valid();
    delete data[key];
    assert.doesNotThrow(() => parseSpec(data), `${key} is optional in the schema but required by the validator`);
  }
});
