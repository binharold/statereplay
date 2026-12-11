import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {createTokenModel, migrateState} from '../src/demo/token-model.mjs';
import {loadFixture} from '../src/demo/fixture.mjs';
import {Status, compareReplay} from '../src/core/replay.mjs';

const fixture = await loadFixture(new URL('../examples/demo.json', import.meta.url));

/** Rehearses the demo fixture in memory; `overrides` replace any compareReplay option. */
const rehearse = ({dropAllowances = false, ...overrides} = {}) => compareReplay({
  ...fixture,
  before: createTokenModel(fixture),
  after: createTokenModel(migrateState(fixture, {dropAllowances})),
  ...overrides
});

describe('compareReplay', () => {
  test('a faithful migration passes and keeps coverage gaps visible', async () => {
    const report = await rehearse();
    assert.equal(report.status, Status.PASS);
    assert.equal(report.firstDivergence, null);
    assert.deepEqual(report.summary, {PASS: 24, DIFF: 0, ACCEPTED: 0, NOT_CHECKED: 5});
    assert.equal(report.checks.filter(c => c.id === 'receipt').length, 4);
    const overAllowance = report.checks.find(c => c.phase === 'over-allowance' && c.id === 'receipt');
    assert.deepEqual(overAllowance.before, {status: 'REVERT', reason: 'ALLOWANCE', events: []});
  });

  test('a dropped allowance diverges before any replay, then breaks the spend', async () => {
    const report = await rehearse({dropAllowances: true});
    assert.equal(report.status, Status.DIFF);
    assert.deepEqual(report.firstDivergence, {phase: 'after-migration', id: 'allowance(alice,bob)'});
    assert.deepEqual(report.checks.find(c => c.status === Status.DIFF),
      {phase: 'after-migration', id: 'allowance(alice,bob)', status: Status.DIFF, before: '30', after: '0'});
    const spend = report.checks.find(c => c.phase === 'spend' && c.id === 'receipt');
    assert.deepEqual([spend.before.status, spend.after.status], ['OK', 'REVERT']);
  });

  test('checks follow phase order, receipt first, then probes in fixture order', async () => {
    const report = await rehearse();
    const phases = [...new Set(report.checks.map(c => c.phase))];
    assert.deepEqual(phases, ['after-migration', ...fixture.steps.map(s => s.id)]);
    const probeIds = fixture.probes.map(p => p.id);
    assert.deepEqual(report.checks.filter(c => c.phase === 'after-migration').map(c => c.id), probeIds);
    assert.deepEqual(report.checks.filter(c => c.phase === 'spend').map(c => c.id), ['receipt', ...probeIds]);
  });

  test('skipped steps are reported and change nothing', async () => {
    const report = await rehearse({steps: [{id: 'later', skip: 'unsupported'}]});
    assert.deepEqual(report.checks.at(-1), {phase: 'later', id: 'receipt', status: Status.NOT_CHECKED, reason: 'unsupported'});
    assert.equal(report.checks.filter(c => c.phase === 'later').length, 1);
  });

  test('nothing observed means NOT_CHECKED, never PASS', async () => {
    const report = await rehearse({probes: [{id: 'unknown', skip: 'not listed'}], steps: []});
    assert.equal(report.status, Status.NOT_CHECKED);
    assert.deepEqual(report.summary, {PASS: 0, DIFF: 0, ACCEPTED: 0, NOT_CHECKED: 1});
  });
});

describe('accepted diffs', () => {
  test('are reported as ACCEPTED and do not fail the run', async () => {
    const acceptedDiffs = [
      {phase: 'after-migration', id: 'allowance(alice,bob)', reason: 'allowances are re-approved after cutover'},
      {id: 'total_supply()', reason: 'never differs'}
    ];
    const report = await rehearse({dropAllowances: true, steps: [], acceptedDiffs});
    assert.equal(report.status, Status.PASS);
    assert.equal(report.summary.ACCEPTED, 1);
    assert.equal(report.checks.find(c => c.status === Status.ACCEPTED).reason, acceptedDiffs[0].reason);
    assert.deepEqual(report.unusedAcceptedDiffs, [acceptedDiffs[1]], 'unmatched entries are surfaced as stale');
  });

  test('prefer a phase-specific entry over a wildcard one', async () => {
    const report = await rehearse({
      dropAllowances: true,
      steps: [],
      acceptedDiffs: [
        {id: 'allowance(alice,bob)', reason: 'wildcard'},
        {phase: 'after-migration', id: 'allowance(alice,bob)', reason: 'specific'}
      ]
    });
    assert.equal(report.checks.find(c => c.status === Status.ACCEPTED).reason, 'specific');
    assert.deepEqual(report.unusedAcceptedDiffs.map(e => e.reason), ['wildcard']);
  });

  test('a mismatched scoped value cannot fall back to a global exemption', async () => {
    const id = 'allowance(alice,bob)';
    const acceptedDiffs = [
      {id, reason: 'wildcard'},
      {id, phase: 'after-migration', expected: {before: '30', after: '25'}, reason: 'reduced'}
    ];
    const report = await rehearse({dropAllowances: true, steps: [], acceptedDiffs});
    assert.equal(report.status, Status.DIFF);
    assert.deepEqual(report.unusedAcceptedDiffs, acceptedDiffs);
  });

  test('do not hide other differences', async () => {
    const report = await rehearse({
      dropAllowances: true,
      acceptedDiffs: [{phase: 'after-migration', id: 'allowance(alice,bob)', reason: 'only here'}]
    });
    assert.equal(report.status, Status.DIFF);
    assert.deepEqual(report.firstDivergence, {phase: 'spend', id: 'receipt'});
  });
});

describe('adapters', () => {
  const failing = message => async () => { throw new Error(message); };

  test('errors abort the run instead of becoming reverts or passes', async () => {
    await assert.rejects(rehearse({after: {read: failing('RPC down'), execute: failing('RPC down')}}), /RPC down/);
    const model = createTokenModel(fixture);
    await assert.rejects(rehearse({after: {read: model.read, execute: failing('tx lost')}}), /tx lost/);
  });

  test('must implement read and execute', async () => {
    await assert.rejects(rehearse({after: {read: async () => '1'}}), {name: 'TypeError', message: /after must be an adapter/});
    await assert.rejects(rehearse({before: null}), {name: 'TypeError', message: /before must be an adapter/});
  });
});

describe('concurrency', () => {
  /** Wraps a model so every read takes a tick and the peak number of reads in flight is recorded. */
  function tracked(stats, model = createTokenModel(fixture)) {
    return {
      execute: model.execute,
      async read(probe) {
        stats.active += 1;
        stats.peak = Math.max(stats.peak, stats.active);
        stats.reads += 1;
        await new Promise(resolve => setImmediate(resolve));
        stats.active -= 1;
        if (stats.failAt === stats.reads) throw new Error('node went away');
        return model.read(probe);
      }
    };
  }
  const manyProbes = Array.from({length: 20}, (_, i) => ({id: `p${i}`, call: 'total_supply', args: []}));

  test('limits reads in flight and keeps probe order', async () => {
    const stats = {active: 0, peak: 0, reads: 0};
    const report = await rehearse({probes: manyProbes, steps: [], before: tracked(stats), concurrency: 3});
    assert.equal(stats.peak, 3);
    assert.deepEqual(report.checks.map(c => c.id), manyProbes.map(p => p.id));
  });

  test('stops issuing reads after the first failure', async () => {
    const stats = {active: 0, peak: 0, reads: 0, failAt: 2};
    await assert.rejects(rehearse({probes: manyProbes, steps: [], before: tracked(stats), concurrency: 2}), /node went away/);
    assert.ok(stats.reads < manyProbes.length, `issued ${stats.reads} reads after a failure`);
  });

  test('rejects a non-positive limit', async () => {
    await assert.rejects(rehearse({concurrency: 0}), RangeError);
  });
});

describe('audits', () => {
  const audit = (phase, observations, notes) => ({phase, run: async () => ({observations, notes})});

  test('run before the probes, and their observations are compared like probe values', async () => {
    const report = await rehearse({
      steps: [],
      audits: [audit('storage', [
        {id: 'kept', before: '1', after: '1'},
        {id: 'lost', before: '30', after: '0'},
        {id: 'odd slot', skip: 'undecoded'}
      ], ['Storage: 3 slots.'])]
    });
    assert.deepEqual(report.checks.slice(0, 3).map(c => [c.phase, c.id, c.status]), [
      ['storage', 'kept', Status.PASS],
      ['storage', 'lost', Status.DIFF],
      ['storage', 'odd slot', Status.NOT_CHECKED]
    ]);
    assert.equal(report.checks[3].phase, 'after-migration');
    assert.deepEqual(report.firstDivergence, {phase: 'storage', id: 'lost'});
    assert.deepEqual(report.notes, ['Storage: 3 slots.']);
    assert.match(report.coverage, /audit notes/);
  });

  test('accept diffs in their own phase', async () => {
    const report = await rehearse({
      steps: [],
      audits: [audit('storage', [{id: 'version', before: '1', after: '2'}])],
      acceptedDiffs: [{phase: 'storage', id: 'version', reason: 'bumped'}]
    });
    assert.equal(report.status, Status.PASS);
    assert.equal(report.summary.ACCEPTED, 1);
  });

  test('cannot reuse a replay phase', async () => {
    await assert.rejects(rehearse({audits: [audit('spend', [])]}), /Audit phase "spend" collides/);
    await assert.rejects(rehearse({audits: [audit('after-migration', [])]}), /collides/);
    await assert.rejects(rehearse({audits: [audit('x', []), audit('x', [])]}), /collides/);
  });

  test('alone, they say that nothing else was read', async () => {
    const report = await rehearse({probes: [], steps: [], audits: [audit('storage', [])]});
    assert.equal(report.coverage, 'Only the audits ran; no probe was read and no step was replayed.');
  });

  test('without audits the report keeps the explicit-probes coverage note', async () => {
    const report = await rehearse();
    assert.deepEqual(report.notes, []);
    assert.match(report.coverage, /^Explicit probes only/);
  });
});
