import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {hash} from 'starknet';
import {callErrorReason, createStarknetAdapter, displayFelt, eventNamesFromAbi, revertReasonOf} from '../src/starknet/adapter.mjs';

const CONTRACT = '0x00abc';
const ALICE = '0x1';
const BOB = '0x2';
const TRANSFER = hash.getSelectorFromName('Transfer');
const ABI = [
  {type: 'event', name: 'token::Transfer', kind: 'struct', members: []},
  {type: 'event', name: 'token::Event', kind: 'enum', variants: [{name: 'Transfer', type: 'token::Transfer', kind: 'nested'}]}
];

/** A provider and accounts that record every call and answer with canned results. */
function fakeNetwork({receipt = {}, callResult = ['0x1e'], callError} = {}) {
  const calls = [];
  const provider = {
    async callContract(request) {
      calls.push(['call', request]);
      if (callError) throw callError;
      return callResult;
    },
    async waitForTransaction(hash) {
      calls.push(['wait', hash]);
      return {
        isReverted: () => receipt.revertReason !== undefined,
        isSuccess: () => receipt.success ?? true,
        revert_reason: receipt.revertReason,
        events: receipt.events ?? []
      };
    }
  };
  const account = (name, address) => ({
    address,
    async execute(call, details) {
      calls.push(['execute', name, call, details.tip]);
      return {transaction_hash: '0xfeed'};
    }
  });
  return {calls, provider, accounts: {alice: account('alice', ALICE), bob: account('bob', BOB)}};
}

const adapterFor = (network, options = {}) => createStarknetAdapter({...network, address: CONTRACT, ...options});

describe('read', () => {
  test('passes addresses for account references and maps results back to names or decimals', async () => {
    const network = fakeNetwork();
    assert.equal(await adapterFor(network).read({id: 'a', call: 'allowance', args: ['@alice', '@bob']}), '30');
    assert.deepEqual(network.calls[0][1], {contractAddress: CONTRACT, entrypoint: 'allowance', calldata: [ALICE, BOB]});

    assert.equal(await adapterFor(fakeNetwork({callResult: ['0x02']})).read({id: 'o', call: 'owner', args: []}), 'bob');
    assert.deepEqual(await adapterFor(fakeNetwork({callResult: ['0x1e', '0x0']})).read({id: 'w', call: 'wide', args: []}), ['30', '0']);
  });

  test('treats an empty response as an infrastructure error', async () => {
    await assert.rejects(adapterFor(fakeNetwork({callResult: []})).read({id: 'b', call: 'balance_of', args: ['@alice']}), /Empty response/);
  });

  test('passes plain felts through and rejects unknown references, prototype keys included', async () => {
    const network = fakeNetwork();
    await adapterFor(network).read({id: 'c', call: 'balance_of', args: ['constructor', '0x5']});
    assert.deepEqual(network.calls[0][1].calldata, ['constructor', '0x5']);
    for (const ref of ['@mallory', '@constructor']) {
      await assert.rejects(adapterFor(network).read({id: 'c', call: 'balance_of', args: [ref]}), /Unknown account reference/);
    }
  });

  test('uses a custom argument resolver and extra display names', async () => {
    const network = fakeNetwork({callResult: [CONTRACT]});
    const adapter = adapterFor(network, {
      resolveArg: arg => (arg === '$contract' ? CONTRACT : arg),
      names: {[BigInt(CONTRACT).toString()]: 'contract'}
    });
    assert.equal(await adapter.read({id: 'self', call: 'owner', args: ['$contract']}), 'contract');
    assert.deepEqual(network.calls[0][1].calldata, [CONTRACT]);
    assert.equal(adapter.label(2n ** 200n), '0x' + (2n ** 200n).toString(16));
  });
});

describe('read errors', () => {
  /** An error shaped like starknet.js's RpcError. */
  const rpcError = (code, data) => Object.assign(new Error(`RPC: ${code}`), {code, baseError: {code, data}});
  const readWith = callError => adapterFor(fakeNetwork({callError})).read({id: 'b', call: 'balance_of', args: ['@alice']});

  test('a panic in the getter is a value carrying the panic message', async () => {
    const data = {revert_error: {contract_address: CONTRACT, error: '["0x42414c414e4345"]'}};
    assert.equal(await readWith(rpcError(40, data)), 'REVERT: BALANCE');
  });

  test('a getter the new class removed is a value, not a crash', async () => {
    assert.equal(await readWith(rpcError(21)), 'REVERT: entrypoint not found');
  });

  test('transport failures and unknown contracts still throw', async () => {
    await assert.rejects(readWith(new Error('fetch failed')), /fetch failed/);
    await assert.rejects(readWith(rpcError(20)), /RPC: 20/);
  });
});

describe('execute', () => {
  test('keeps only the contract events, named from the ABI, with accounts as names', async () => {
    const network = fakeNetwork({receipt: {events: [
      {from_address: '0xabc', keys: [TRANSFER, ALICE, BOB], data: ['0xa']},
      {from_address: '0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7', keys: [TRANSFER], data: ['0x5']}
    ]}});
    const receipt = await adapterFor(network, {abi: ABI}).execute({id: 's', caller: 'bob', call: 'transfer_from', args: ['@alice', '@bob', '10']});
    assert.deepEqual(receipt, {status: 'OK', events: [{name: 'Transfer', keys: ['alice', 'bob'], data: ['10']}]});
    assert.deepEqual(network.calls[0], ['execute', 'bob', [{contractAddress: CONTRACT, entrypoint: 'transfer_from', calldata: [ALICE, BOB, '10']}], 0]);
  });

  test('names unknown events by their selector, and events without keys as anonymous', async () => {
    const network = fakeNetwork({receipt: {events: [
      {from_address: CONTRACT, keys: ['0xff'], data: []},
      {from_address: CONTRACT, keys: [], data: ['0x1']}
    ]}});
    const receipt = await adapterFor(network).execute({id: 's', caller: 'alice', call: 'ping', args: []});
    assert.deepEqual(receipt.events, [{name: '0xff', keys: [], data: []}, {name: '(anonymous)', keys: [], data: ['alice']}]);
  });

  test('returns reverts as results with the panic message', async () => {
    const trace = 'Transaction execution has failed:\n0: Error in the called contract (...):\n0x414c4c4f57414e4345 (\'ALLOWANCE\').\n';
    const receipt = await adapterFor(fakeNetwork({receipt: {revertReason: trace}}))
      .execute({id: 's', caller: 'alice', call: 'transfer', args: ['@bob', '1']});
    assert.deepEqual(receipt, {status: 'REVERT', reason: 'ALLOWANCE', events: []});
    const bare = await adapterFor(fakeNetwork({receipt: {revertReason: ''}})).execute({id: 's', caller: 'alice', call: 'x', args: []});
    assert.deepEqual(bare, {status: 'REVERT', events: []}, 'no reason key when the trace is empty');
  });

  test('sends a multicall as one transaction', async () => {
    const network = fakeNetwork();
    const receipt = await adapterFor(network).execute({id: 'm', caller: 'alice', calls: [
      {call: 'upgrade', args: ['0x7']},
      {call: 'migrate', args: ['1', '@bob']}
    ]});
    assert.equal(receipt.status, 'OK');
    assert.deepEqual(network.calls, [['execute', 'alice', [
      {contractAddress: CONTRACT, entrypoint: 'upgrade', calldata: ['0x7']},
      {contractAddress: CONTRACT, entrypoint: 'migrate', calldata: ['1', BOB]}
    ], 0], ['wait', '0xfeed']]);
  });

  test('throws on unknown outcomes and unknown callers', async () => {
    const adapter = adapterFor(fakeNetwork({receipt: {success: false}}));
    await assert.rejects(adapter.execute({id: 's', caller: 'alice', call: 'transfer', args: ['@bob', '1']}), /Unexpected receipt/);
    await assert.rejects(adapter.execute({id: 's', caller: 'mallory', call: 'transfer', args: ['@bob', '1']}), /Unknown caller: mallory/);
    await assert.rejects(adapter.execute({id: 's', caller: 'toString', call: 'transfer', args: ['@bob', '1']}), /Unknown caller: toString/);
  });
});

test('revertReasonOf extracts short-string panics and falls back to the last line', () => {
  assert.equal(revertReasonOf("...\n0x42414c414e4345 ('BALANCE').\n"), 'BALANCE');
  assert.equal(revertReasonOf("0x753132385f616464204f766572666c6f77 ('u128_add Overflow')."), 'u128_add Overflow');
  assert.equal(revertReasonOf('failed\nOut of gas'), 'Out of gas');
  assert.equal(revertReasonOf(''), undefined);
  assert.equal(revertReasonOf(undefined), undefined);
});

test('eventNamesFromAbi reads nested variants and accepts a JSON string', () => {
  const names = eventNamesFromAbi(JSON.stringify(ABI));
  assert.deepEqual([...names.values()], ['Transfer']);
  assert.equal(names.get(BigInt(TRANSFER).toString()), 'Transfer');
  assert.equal(eventNamesFromAbi(undefined).size, 0);
});

test('displayFelt shows amounts in decimal and addresses or hashes in hex', () => {
  assert.equal(displayFelt('0x1e'), '30');
  assert.equal(displayFelt(2n ** 128n - 1n), (2n ** 128n - 1n).toString());
  assert.equal(displayFelt(2n ** 128n), '0x100000000000000000000000000000000');
});

test('callErrorReason decodes nested panic data', () => {
  const nested = {revert_error: {error: {contract_address: '0x1', error: '["0x414c4c4f57414e4345", "0xff"]'}}};
  assert.equal(callErrorReason(nested), 'ALLOWANCE, 0xff');
  assert.equal(callErrorReason({revert_error: {error: 'Entry point not found'}}), 'Entry point not found');
  assert.equal(callErrorReason({revert_error: {error: '["0x0"]'}}), '0x0');
  assert.equal(callErrorReason({revert_error: {error: '[]'}}), '[]');
  assert.equal(callErrorReason(undefined), 'contract error');
});
