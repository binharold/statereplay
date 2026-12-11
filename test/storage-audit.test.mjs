import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {compareReplay} from '../src/core/replay.mjs';
import {STORAGE_PHASE, storageAudit} from '../src/starknet/storage-audit.mjs';
import {storageAddress, valueSlots} from '../src/starknet/storage.mjs';

const ALICE = '1001';
const BOB = '1002';
const NAMES = new Map([[ALICE, 'alice'], [BOB, 'bob']]);
const label = felt => NAMES.get(felt) ?? felt;

const LAYOUT = {
  admin: {keys: 0, slots: 1},
  balances: {keys: 1, slots: 1},
  allowances: {keys: 2, slots: 1},
  ledger: {keys: 1, slots: 1},
  approvals: {keys: 2, slots: 1}
};
const MOVES = [{from: 'balances', to: 'ledger'}, {from: 'allowances', to: 'approvals'}];

/** Storage as `address → value` from `[variable, keys, value]` rows (one-slot values). */
const slots = rows => new Map(rows.map(([variable, keys, value]) => [storageAddress(variable, keys).toString(), value]));

const BASELINE = [
  ['admin', [], ALICE],
  ['balances', [ALICE], '70'],
  ['balances', [BOB], '30'],
  ['allowances', [ALICE, BOB], '5'],
  ['allowances', [BOB, ALICE], '0']
];
const FAITHFUL = [
  ['ledger', [ALICE], '70'], ['balances', [ALICE], '0'],
  ['ledger', [BOB], '30'], ['balances', [BOB], '0'],
  ['approvals', [ALICE, BOB], '5'], ['allowances', [ALICE, BOB], '0']
];

/**
 * Runs the audit over a baseline and the rows a migration wrote; reads after the
 * migration see the baseline overwritten by those rows.
 */
async function audit(written, {baseline = slots(BASELINE), layout = LAYOUT, moves = MOVES, candidateKeys = [ALICE, BOB]} = {}) {
  const migrationWrites = written instanceof Map ? written : slots(written);
  const after = new Map([...baseline, ...migrationWrites]);
  const reads = [];
  const result = await storageAudit({
    layout, moves, baseline, migrationWrites, candidateKeys, label,
    readAfter: async address => { reads.push(address); return after.get(address) ?? '0'; }
  }).run();
  const byId = Object.fromEntries(result.observations.map(o => [o.id, o]));
  return {...result, byId, reads};
}

describe('moves', () => {
  test('a faithful migration matches every non-zero source entry', async () => {
    const {observations, notes} = await audit(FAITHFUL);
    assert.deepEqual(observations, [
      {id: 'balances[alice] → ledger[alice]', before: '70', after: '70'},
      {id: 'balances[bob] → ledger[bob]', before: '30', after: '30'},
      {id: 'allowances[alice,bob] → approvals[alice,bob]', before: '5', after: '5'},
      {id: 'admin', before: 'alice', after: 'alice'}
    ]);
    assert.deepEqual(notes, [
      'Storage: 5/5 slots written before the migration decoded, 6/6 slots written by it decoded; 4 entries compared.'
    ]);
  });

  test('an entry the migration forgot shows up as a zero destination', async () => {
    const {byId} = await audit(FAITHFUL.filter(([variable]) => !variable.startsWith('appro')));
    assert.deepEqual(byId['allowances[alice,bob] → approvals[alice,bob]'], {
      id: 'allowances[alice,bob] → approvals[alice,bob]', before: '5', after: '0'
    });
  });

  test('a destination written without a source is compared with the source, zero', async () => {
    const {byId} = await audit([...FAITHFUL, ['approvals', [BOB, ALICE], '9']]);
    assert.deepEqual(byId['allowances[bob,alice] → approvals[bob,alice]'].after, '9');
    assert.deepEqual(byId['allowances[bob,alice] → approvals[bob,alice]'].before, '0');
  });

  test('a value moved to the wrong key is caught on both keys', async () => {
    const swapped = FAITHFUL.map(([variable, keys, value]) => (variable === 'ledger' ? [variable, keys, value === '70' ? '30' : '70'] : [variable, keys, value]));
    const {byId} = await audit(swapped);
    assert.deepEqual([byId['balances[alice] → ledger[alice]'].after, byId['balances[bob] → ledger[bob]'].after], ['30', '70']);
  });
});

describe('preservation', () => {
  test('a variable outside every move must keep its value', async () => {
    const {byId} = await audit([...FAITHFUL, ['admin', [], BOB]]);
    assert.deepEqual(byId.admin, {id: 'admin', before: 'alice', after: 'bob'});
  });

  test('a new entry the migration writes into an untouched variable is compared with zero', async () => {
    const layout = {...LAYOUT, paused: {keys: 0, slots: 1}};
    const {byId} = await audit([...FAITHFUL, ['paused', [], '1']], {layout});
    assert.deepEqual(byId.paused, {id: 'paused', before: '0', after: '1'});
  });
});

describe('coverage', () => {
  test('slots that match no variable and candidate key are reported, not ignored', async () => {
    const baseline = slots([...BASELINE, ['balances', ['77'], '1']]);
    const written = slots([...FAITHFUL, ['mystery', [], '1'], ['other', [], '2'], ['more', [], '3'], ['last', [], '4']]);
    const {observations, notes} = await audit(written, {baseline});
    const gaps = observations.filter(o => 'skip' in o);
    assert.deepEqual(gaps.map(g => g.id), ['undecoded slots before migration', 'undecoded slots written by migration']);
    assert.match(gaps[0].skip, /^1 slot\(s\) match no declared variable and candidate key: 0x[0-9a-f]+$/);
    assert.match(gaps[1].skip, /^4 slot\(s\) .*: 0x[0-9a-f]+, 0x[0-9a-f]+, 0x[0-9a-f]+, …$/);
    assert.match(notes[0], /^Storage: 5\/6 slots written before the migration decoded, 6\/10 slots written by it decoded;/);
  });

  test('a candidate key makes the slot decodable', async () => {
    const baseline = slots([...BASELINE, ['balances', ['77'], '1']]);
    const {observations} = await audit([...FAITHFUL, ['ledger', ['77'], '1']], {baseline, candidateKeys: [ALICE, BOB, '77']});
    assert.ok(observations.every(o => !('skip' in o)));
    assert.ok(observations.some(o => o.id === 'balances[77] → ledger[77]'));
  });
});

test('wide values are read slot by slot and shown as arrays', async () => {
  const layout = {old: {keys: 1, slots: 2}, new: {keys: 1, slots: 2}};
  const [low, high] = valueSlots('old', [ALICE], 2);
  const baseline = new Map([[low, '5'], [high, '1']]);
  const [newLow, newHigh] = valueSlots('new', [ALICE], 2);
  const {observations, reads} = await audit(new Map([[newLow, '5'], [newHigh, '0']]), {
    baseline, layout, moves: [{from: 'old', to: 'new'}]
  });
  assert.deepEqual(observations, [{id: 'old[alice] → new[alice]', before: ['5', '1'], after: ['5', '0']}]);
  assert.deepEqual(reads, [newLow, newHigh]);
});

test('the audit plugs into compareReplay under the storage phase', async () => {
  const adapter = {read: async () => '0', execute: async () => ({status: 'OK'})};
  const migrationWrites = slots(FAITHFUL.filter(([variable]) => variable !== 'approvals'));
  const baseline = slots(BASELINE);
  const after = new Map([...baseline, ...migrationWrites]);
  const report = await compareReplay({
    before: adapter,
    after: adapter,
    probes: [],
    audits: [storageAudit({
      layout: LAYOUT, moves: MOVES, baseline, migrationWrites, candidateKeys: [ALICE, BOB], label,
      readAfter: async address => after.get(address) ?? '0'
    })]
  });
  assert.equal(report.status, 'DIFF');
  assert.deepEqual(report.firstDivergence, {phase: STORAGE_PHASE, id: 'allowances[alice,bob] → approvals[alice,bob]'});
  assert.equal(report.notes.length, 1);
});

test('entries follow the declared layout and key order, whatever order the node used', async () => {
  const forward = await audit(FAITHFUL);
  const reversed = await audit(new Map([...slots(FAITHFUL)].reverse()), {baseline: new Map([...slots(BASELINE)].reverse())});
  assert.deepEqual(reversed.observations, forward.observations);
  const byCandidates = await audit(FAITHFUL, {candidateKeys: [BOB, ALICE]});
  assert.deepEqual(byCandidates.observations.slice(0, 2).map(o => o.id),
    ['balances[bob] → ledger[bob]', 'balances[alice] → ledger[alice]']);
});
