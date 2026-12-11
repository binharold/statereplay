import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, test} from 'node:test';
import {InputError} from '../src/core/validation.mjs';
import {loadFixture, parseFixture} from '../src/demo/fixture.mjs';
import {U128_MAX} from '../src/demo/token.mjs';

const valid = () => ({
  balances: {alice: '100', bob: '0'},
  allowances: [{owner: 'alice', spender: 'bob', amount: '30'}],
  probes: [{id: 'balance(alice)', call: 'balance_of', args: ['@alice']}],
  steps: [{id: 'spend', caller: 'bob', call: 'transfer_from', args: ['@alice', '@bob', '10']}]
});

/** Asserts that parsing fails with an InputError at `path` whose message matches `detail`. */
function assertInvalid(data, path, detail) {
  assert.throws(() => parseFixture(data), error => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error}`);
    assert.equal(error.path, path);
    assert.match(error.message, detail);
    return true;
  });
}

describe('parseFixture accepts', () => {
  test('the bundled demo', async () => {
    const fixture = await loadFixture(new URL('../examples/demo.json', import.meta.url));
    assert.equal(fixture.probes.length, 5);
    assert.equal(fixture.steps.length, 4);
    assert.deepEqual(fixture.acceptedDiffs, []);
  });

  test('a fixture without allowances or steps', () => {
    const fixture = parseFixture({balances: {alice: '1'}, probes: []});
    assert.deepEqual([fixture.allowances, fixture.steps], [[], []]);
  });

  test('amounts up to u128::MAX', () => {
    assert.doesNotThrow(() => parseFixture({balances: {alice: U128_MAX.toString()}, probes: []}));
  });

  test('records copied without unknown properties', () => {
    const data = valid();
    data.probes[0].note = 'ignored';
    assert.deepEqual(parseFixture(data).probes[0], {id: 'balance(alice)', call: 'balance_of', args: ['@alice']});
  });
});

describe('parseFixture turns unobservable records into explained gaps', () => {
  const cases = [
    ['an account outside the inventory', {id: 'p', call: 'balance_of', args: ['@dave']}, 'Account "dave" is outside the fixture inventory.'],
    ['an unlisted allowance pair', {id: 'p', call: 'allowance', args: ['@bob', '@alice']}, 'Allowance bob:alice is not listed in the fixture.'],
    ['an unsupported read', {id: 'p', call: 'name', args: []}, 'Unsupported read "name".'],
    ['an explicit skip', {id: 'p', skip: 'not inventoried'}, 'not inventoried']
  ];
  for (const [name, probe, reason] of cases) {
    test(name, () => {
      const data = valid();
      data.probes = [probe];
      assert.deepEqual(parseFixture(data).probes, [{id: 'p', skip: reason}]);
    });
  }

  test('an unsupported step, and a step that depends on an unlisted allowance', () => {
    const data = valid();
    data.steps = [
      {id: 'mint', caller: 'alice', call: 'mint', args: ['1']},
      {id: 'approve', caller: 'bob', call: 'approve', args: ['@alice', '1']}
    ];
    assert.deepEqual(parseFixture(data).steps, [
      {id: 'mint', skip: 'Unsupported step "mint".'},
      {id: 'approve', skip: 'Allowance bob:alice is not listed in the fixture.'}
    ]);
  });
});

describe('parseFixture rejects', () => {
  const cases = [
    ['a non-object', () => [], '$', /expected a JSON object/],
    ['an unknown top-level key', d => { d.extra = 1; }, 'extra', /unknown key/],
    ['a negative balance', d => { d.balances.alice = -1; }, 'balances.alice', /u128/],
    ['a zero-padded balance', d => { d.balances.alice = '007'; }, 'balances.alice', /u128/],
    ['a balance above u128', d => { d.balances.alice = (U128_MAX + 1n).toString(); }, 'balances.alice', /u128/],
    ['a supply above u128', d => { d.balances = {alice: U128_MAX.toString(), bob: '1'}; d.allowances = []; }, 'balances', /total supply/],
    ['a bad account name', d => { d.balances['9lives'] = '1'; }, 'balances.9lives', /account names/],
    ['a duplicate allowance', d => { d.allowances.push({...d.allowances[0]}); }, 'allowances[1]', /duplicate allowance alice:bob/],
    ['an allowance for an unknown account', d => { d.allowances[0].spender = 'dave'; }, 'allowances[0].spender', /listed in balances/],
    ['a prototype key as account', d => { d.allowances[0].spender = 'constructor'; }, 'allowances[0].spender', /listed in balances/],
    ['a duplicate probe id', d => { d.probes.push({...d.probes[0]}); }, 'probes[1].id', /duplicate id/],
    ['a wrong argument count', d => { d.probes[0].args = []; }, 'probes[0].args', /balance_of takes 1 argument/],
    ['non-string arguments', d => { d.probes[0].args = [1]; }, 'probes[0].args', /array of strings/],
    ['a skip with a call', d => { d.probes[0] = {id: 'x', skip: 'gap', call: 'balance_of'}; }, 'probes[0]', /cannot also have a call/],
    ['a step without caller', d => { delete d.steps[0].caller; }, 'steps[0].caller', /account name/],
    ['a fractional amount', d => { d.steps[0].args[2] = '1.5'; }, 'steps[0].args[2]', /u128/],
    ['a bare account name', d => { d.steps[0].args[0] = 'alice'; }, 'steps[0].args[0]', /account reference such as "@alice"/],
    ['an invalid account reference', d => { d.probes[0].args[0] = '@not valid'; }, 'probes[0].args[0]', /account reference/],
    ['the reserved probe id', d => { d.probes[0].id = 'receipt'; }, 'probes[0].id', /reserved/],
    ['the reserved step id', d => { d.steps[0].id = 'after-migration'; }, 'steps[0].id', /reserved/],
    ['an accepted diff for an unknown probe', d => { d.acceptedDiffs = [{id: 'nope', reason: 'x'}]; }, 'acceptedDiffs[0].id', /probe id/],
    ['an accepted diff for an unknown phase', d => { d.acceptedDiffs = [{phase: 'nope', id: 'receipt', reason: 'x'}]; }, 'acceptedDiffs[0].phase', /expected one of: after-migration, spend/],
    ['a receipt acceptance without phase', d => { d.acceptedDiffs = [{id: 'receipt', reason: 'x'}]; }, 'acceptedDiffs[0].phase', /must name its step/],
    ['an accepted diff without reason', d => { d.acceptedDiffs = [{id: 'balance(alice)', reason: ' '}]; }, 'acceptedDiffs[0].reason', /explanation/]
  ];
  for (const [name, mutate, path, detail] of cases) {
    test(name, () => {
      const data = valid();
      assertInvalid(mutate(data) ?? data, path, detail);
    });
  }
});

test('accepted diffs are normalized', () => {
  const data = valid();
  data.acceptedDiffs = [
    {id: 'balance(alice)', reason: 'rebased', extra: true},
    {phase: 'spend', id: 'receipt', reason: 'new event'}
  ];
  assert.deepEqual(parseFixture(data).acceptedDiffs, [
    {id: 'balance(alice)', reason: 'rebased'},
    {phase: 'spend', id: 'receipt', reason: 'new event'}
  ]);
});

test('loadFixture reports invalid JSON as an InputError', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'statereplay-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'broken.json');
  await writeFile(file, '{"balances":');
  await assert.rejects(loadFixture(file), {name: 'InputError', path: '$', message: /^Invalid fixture at \$: not valid JSON/});
});

test('the JSON Schema lists the same top-level keys the validator accepts', async () => {
  const schema = JSON.parse(await readFile(new URL('../schema/fixture.schema.json', import.meta.url), 'utf8'));
  const accepted = Object.keys(schema.properties).sort();
  for (const key of accepted) {
    const data = {...valid(), [key]: valid()[key] ?? []};
    if (key === '$schema') data.$schema = 'x';
    assert.doesNotThrow(() => parseFixture(data), `schema key ${key} is rejected by the validator`);
  }
  assertInvalid({...valid(), extra: 1}, 'extra', /unknown key/);
  assert.deepEqual(schema.required, ['balances', 'probes']);
});
