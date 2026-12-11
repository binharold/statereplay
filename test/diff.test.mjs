import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ABSENT, changesBetween, describeChange, preview} from '../src/core/diff.mjs';

test('equal values have no changes', () => {
  assert.deepEqual(changesBetween({a: [1, {b: 2}]}, {a: [1, {b: 2}]}), []);
});

test('scalars and mismatched shapes are reported whole', () => {
  assert.deepEqual(changesBetween('30', '0'), [{path: '', before: '30', after: '0'}]);
  assert.deepEqual(changesBetween([1], [1, 2]), [{path: '', before: [1], after: [1, 2]}]);
  assert.deepEqual(changesBetween({a: 1}, [1]), [{path: '', before: {a: 1}, after: [1]}]);
});

test('objects and equal-length arrays are compared member by member', () => {
  const before = {status: 'OK', events: [{name: 'Transfer', data: ['10']}]};
  const after = {status: 'OK', events: [{name: 'Transfer', data: ['9']}], reason: 'x', 'odd key': 1};
  assert.deepEqual(changesBetween(before, after), [
    {path: 'events[0].data[0]', before: '10', after: '9'},
    {path: 'reason', before: ABSENT, after: 'x'},
    {path: '["odd key"]', before: ABSENT, after: 1}
  ]);
});

test('previews stay short and single-line', () => {
  assert.equal(preview(ABSENT), '(absent)');
  assert.equal(preview(10n), '"10"');
  assert.equal(preview(Array.from({length: 30}, (_, i) => i)), '[30 items]');
  assert.equal(preview([['x'.repeat(70)]]), '[1 item]');
  assert.equal(preview({long: 'x'.repeat(70)}), '{1 key}');
  assert.equal(preview('y'.repeat(100)).length, 60);
});

test('describeChange joins paths, previews and arrows', () => {
  assert.equal(describeChange('30', '0'), '"30" → "0"');
  assert.equal(
    describeChange({status: 'OK', events: []}, {status: 'REVERT', reason: 'ALLOWANCE', events: []}),
    'status: "OK" → "REVERT"; reason: (absent) → "ALLOWANCE"'
  );
});
