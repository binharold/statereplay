// Rehearses the bundled example on real starknet-devnet nodes.
// Needs `scarb build` in contracts/ and starknet-devnet on PATH (or DEVNET_BIN).
import assert from 'node:assert/strict';
import {after, before, describe, test} from 'node:test';
import {INITIAL_PHASE, Status, compareReplay} from '../../src/core/replay.mjs';
import {FUZZ_STATE} from '../../src/demo/random-scenario.mjs';
import {createTokenModel, migrateState} from '../../src/demo/token-model.mjs';
import {DevnetPool} from '../../src/starknet/devnet.mjs';
import {rehearse} from '../../src/starknet/rehearsal.mjs';
import {MIGRATION_PHASE, loadSpec} from '../../src/starknet/spec.mjs';
import {STORAGE_PHASE} from '../../src/starknet/storage-audit.mjs';

const spec = await loadSpec(new URL('../../examples/token-upgrade.rehearsal.json', import.meta.url));
const pool = new DevnetPool();
/** @type {Record<string, import('../../src/core/replay.mjs').Report>} */
let reports;

before(async () => { reports = await rehearse(spec, {pool}); });
after(() => pool.close());

const checksIn = (report, phase) => report.checks.filter(check => check.phase === phase);
const UPGRADE_NOTE = 'Class replaced: TokenV1 → TokenV2.';
const FULL_STORAGE_NOTE = 'Storage: 4/4 slots written before the migration decoded, 4/4 slots written by it decoded; 4 entries compared.';
const NEW_GETTER = ['version()', 'REVERT: entrypoint not found', '2'];

describe('the atomic plan', () => {
  test('passes, with the new getter accepted and nothing left unchecked', () => {
    const report = reports.atomic;
    assert.equal(report.status, Status.PASS);
    assert.deepEqual(report.summary, {PASS: 16, DIFF: 0, ACCEPTED: 3, NOT_CHECKED: 0});
    assert.deepEqual(report.unusedAcceptedDiffs, []);
    const accepted = report.checks.filter(check => check.status === Status.ACCEPTED);
    assert.deepEqual(accepted.map(({phase, id, before, after}) => [phase, id, before, after]),
      ['after-migration', 'spend', 'transfer'].map(phase => [phase, ...NEW_GETTER]));
  });

  test('runs as one transaction, so nothing is read in flight', () => {
    assert.deepEqual(checksIn(reports.atomic, MIGRATION_PHASE).map(check => check.id),
      ['#1 upgrade + migrate_balances + migrate_allowances']);
    assert.deepEqual(reports.atomic.notes, [UPGRADE_NOTE, FULL_STORAGE_NOTE]);
  });

  test('audits each moved entry and each preserved variable by slot', () => {
    assert.deepEqual(checksIn(reports.atomic, STORAGE_PHASE).map(({id, before, after}) => [id, before, after]), [
      ['balances[alice] → ledger[alice]', '100', '100'],
      ['allowances[alice,bob] → approvals[alice,bob]', '30', '30'],
      ['admin', 'alice', 'alice'],
      ['supply', '100', '100']
    ]);
  });
});

describe('the sequential plan', () => {
  test('ends in the right state', () => {
    const report = reports.sequential;
    for (const phase of [STORAGE_PHASE, INITIAL_PHASE, 'spend', 'transfer']) {
      assert.ok(checksIn(report, phase).every(check => check.status !== Status.DIFF), phase);
    }
  });

  test('but exposes a zero balance between its first two transactions', () => {
    const report = reports.sequential;
    assert.equal(report.status, Status.DIFF);
    assert.deepEqual(report.summary, {PASS: 23, DIFF: 1, ACCEPTED: 5, NOT_CHECKED: 0});
    assert.deepEqual(report.firstDivergence, {phase: 'after #1 upgrade', id: 'balance(alice)'});
    const [exposed] = report.checks.filter(check => check.status === Status.DIFF);
    assert.deepEqual([exposed.before, exposed.after], ['100', '0']);
    assert.deepEqual(checksIn(report, 'after #2 migrate_balances').map(check => check.status),
      [Status.PASS, Status.PASS, Status.PASS, Status.ACCEPTED]);
    assert.match(report.notes[1], /^In flight: 1 of 8 reads between the plan's 3 transactions differ from the baseline/);
  });
});

describe('the plan that forgets allowances', () => {
  test('first diverges in storage, before any user transaction', () => {
    const report = reports['forgets-allowances'];
    assert.equal(report.status, Status.DIFF);
    assert.deepEqual(report.firstDivergence, {phase: STORAGE_PHASE, id: 'allowances[alice,bob] → approvals[alice,bob]'});
    const lost = checksIn(report, STORAGE_PHASE).find(check => check.status === Status.DIFF);
    assert.deepEqual([lost.before, lost.after], ['30', '0']);
  });

  test('then breaks the spend that relies on the allowance', () => {
    const spend = reports['forgets-allowances'].checks.find(check => check.phase === 'spend' && check.id === 'receipt');
    assert.deepEqual(spend.before, {status: 'OK', events: [{name: 'Transfer', keys: ['alice', 'carol'], data: ['10']}]});
    assert.deepEqual(spend.after, {status: 'REVERT', reason: 'ALLOWANCE', events: []});
  });

  test('replays exactly like the in-memory model of the same mistake', async () => {
    const tokenProbes = spec.probes.filter(probe => probe.id !== 'version()');
    const model = await compareReplay({
      before: createTokenModel(FUZZ_STATE),
      after: createTokenModel(migrateState(FUZZ_STATE, {dropAllowances: true})),
      probes: tokenProbes,
      steps: spec.steps
    });
    const replayed = reports['forgets-allowances'].checks.filter(check =>
      check.phase !== MIGRATION_PHASE && check.phase !== STORAGE_PHASE && check.id !== 'version()');
    assert.equal(replayed[0].phase, INITIAL_PHASE);
    assert.deepEqual(replayed, model.checks);
  });
});

describe('the plan run by the wrong account', () => {
  test('stops at the reverted upgrade and compares nothing else', () => {
    const report = reports['wrong-admin'];
    assert.equal(report.status, Status.DIFF);
    assert.deepEqual(report.checks, [
      {phase: MIGRATION_PHASE, id: '#1 upgrade', status: Status.DIFF, before: 'OK', after: 'REVERT: ADMIN'}
    ]);
    assert.deepEqual(report.notes, ['The plan stopped at #1 upgrade; nothing after it ran or was compared.']);
    assert.deepEqual(report.unusedAcceptedDiffs, [], 'acceptances for phases that never ran are not reported as stale');
    assert.match(report.coverage, /^Only the audits ran/);
  });
});
