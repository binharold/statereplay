import assert from 'node:assert/strict';
import {test} from 'node:test';
import {contractHistory} from '../src/starknet/history.mjs';

const CONTRACT = '0x0abc';
const OTHER = '0xdef';

/** A provider whose state updates are given per block number. */
function provider(updates) {
  const requested = [];
  return {
    requested,
    async getStateUpdate(block) {
      requested.push(block);
      return {state_diff: updates[block] ?? {}};
    }
  };
}

test('collects the last value written to each slot of the contract in the range', async () => {
  const node = provider({
    3: {storage_diffs: [
      {address: '0xabc', storage_entries: [{key: '0x10', value: '0x1'}, {key: '0x11', value: '0x2'}]},
      {address: OTHER, storage_entries: [{key: '0x10', value: '0x99'}]}
    ]},
    4: {storage_diffs: [{address: CONTRACT, storage_entries: [{key: '0x10', value: '0x0'}]}]},
    5: {replaced_classes: [{contract_address: OTHER, class_hash: '0x7'}]}
  });
  const history = await contractHistory(node, CONTRACT, {fromBlock: 3, toBlock: 5});
  assert.deepEqual([...history.writes], [['16', '0'], ['17', '2']]);
  assert.equal(history.replacedClass, null, 'another contract\'s upgrade is ignored');
  assert.equal(history.blocks, 3);
  assert.deepEqual(node.requested.sort(), [3, 4, 5]);
});

test('reports the class the contract was replaced with last', async () => {
  const node = provider({
    1: {replaced_classes: [{contract_address: CONTRACT, class_hash: '0x5'}]},
    2: {replaced_classes: [{contract_address: CONTRACT, class_hash: '0x6'}]}
  });
  assert.equal((await contractHistory(node, CONTRACT, {fromBlock: 1, toBlock: 2})).replacedClass, '0x6');
});

test('an empty range reads nothing', async () => {
  const node = provider({});
  const history = await contractHistory(node, CONTRACT, {fromBlock: 5, toBlock: 4});
  assert.deepEqual([history.writes.size, history.blocks, node.requested], [0, 0, []]);
});

test('node errors propagate', async () => {
  const failing = {getStateUpdate: async () => { throw new Error('block not found'); }};
  await assert.rejects(contractHistory(failing, CONTRACT, {fromBlock: 0, toBlock: 1}), /block not found/);
});
