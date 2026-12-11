import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compareReplay} from '../src/replay.mjs';
import {model, probes, steps} from '../examples/scenario.mjs';

test('correct migration matches while preserving unknown coverage', async () => {
  const r = await compareReplay({before: model(), after: model(), probes, steps});
  assert.equal(r.status, 'PASS');
  assert.ok(r.checks.some(c => c.status === 'NOT_CHECKED'));
  assert.equal(r.checks.filter(c => c.id === 'receipt').length, 4);
  assert.equal(r.checks.find(c => c.phase === 'over-allowance' && c.id === 'receipt').before.status, 'REVERT');
});
test('detects omitted allowance before any replay and subsequent revert', async () => {
  const r = await compareReplay({before: model(), after: model({dropAllowance: true}), probes, steps});
  assert.equal(r.status, 'DIFF');
  const d = r.checks.find(c => c.status === 'DIFF');
  assert.deepEqual(d, {phase:'after-migration', id:'allowance(alice,bob)', status:'DIFF', before:'30', after:'0'});
  const spend = r.checks.find(c => c.phase === 'spend' && c.id === 'receipt');
  assert.equal(spend.before.status, 'OK');
  assert.equal(spend.after.status, 'REVERT');
});
test('empty or explicitly skipped observations cannot produce PASS', async () => {
  assert.equal((await compareReplay({before:model(), after:model(), probes:[{id:'unknown',skip:'not listed'}], steps:[]})).status,'NOT_CHECKED');
});
test('adapter errors never become application reverts or passing checks', async () => {
  const bad = {read: async () => { throw Error('RPC unavailable'); }};
  await assert.rejects(compareReplay({before:model(), after:bad, probes, steps}), /RPC unavailable/);
});
