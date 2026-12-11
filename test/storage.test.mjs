import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MAX_KEY_COMBINATIONS, STORAGE_ADDRESS_BOUND, StorageDecoder, storageAddress, valueSlots} from '../src/starknet/storage.mjs';

// Addresses read back from the TokenV1 contract on starknet-devnet 0.12.0 (--seed 42).
const ALICE = '0x34ba56f92265f0868c57d3fe72ecab144fc96f97954bbbc4252cef8e8a979ba';
const BOB = '0x2939f2dc3f80cc7d620e8a86f2e69c1e187b7ff44b74056647368b5c49dc370';
const SLOTS = {
  admin: 0x23ec0bb4210edd5cba85afd05127efcd2fc6a781bfed49188da1081670b22d8n,
  supply: 0x308cfbb7d2d38db3a215f9728501ac69445a6afbee328cdeae4e23db54b850an,
  balancesAlice: 0x12f02b572023386ad9dcd5c42458223b88e713d6d099535e802838512dcdce4n,
  allowancesAliceBob: 0x1bf319c74c722c8e9abb7690b07f5e2fb54074ed50b9dedd9e0b3023ac8aaffn,
  ledgerAlice: 0x2a12b8c78295d87db8c9121327e26c80426b683e0a6af987ce7bf1f9d2d8705n
};

test('storageAddress matches what Cairo writes on chain', () => {
  assert.equal(storageAddress('admin'), SLOTS.admin);
  assert.equal(storageAddress('supply'), SLOTS.supply);
  assert.equal(storageAddress('balances', [ALICE]), SLOTS.balancesAlice);
  assert.equal(storageAddress('allowances', [ALICE, BOB]), SLOTS.allowancesAliceBob, 'tuple keys hash in order');
  assert.equal(storageAddress('ledger', [ALICE]), SLOTS.ledgerAlice);
  assert.notEqual(storageAddress('allowances', [BOB, ALICE]), SLOTS.allowancesAliceBob);
});

test('addresses stay below 2^251 - 256', () => {
  for (const key of ['0', '1', ALICE, (2n ** 251n).toString()]) {
    const address = storageAddress('balances', [key]);
    assert.ok(address >= 0n && address < STORAGE_ADDRESS_BOUND);
  }
});

test('a wide value occupies consecutive slots from its base address', () => {
  const base = storageAddress('balances', [ALICE]);
  assert.deepEqual(valueSlots('balances', [ALICE], 2), [base.toString(), (base + 1n).toString()]);
});

test('the decoder recovers variable, keys and offset from candidate keys', () => {
  const layout = {admin: {keys: 0, slots: 1}, allowances: {keys: 2, slots: 1}, wide: {keys: 1, slots: 2}};
  const decoder = new StorageDecoder(layout, [ALICE, BOB, BigInt(ALICE)]);
  const alice = BigInt(ALICE).toString();
  const bob = BigInt(BOB).toString();
  assert.deepEqual(decoder.decode(SLOTS.admin), {variable: 'admin', keys: [], offset: 0});
  assert.deepEqual(decoder.decode('0x' + SLOTS.allowancesAliceBob.toString(16)), {variable: 'allowances', keys: [alice, bob], offset: 0});
  assert.deepEqual(decoder.decode(storageAddress('wide', [BOB]) + 1n), {variable: 'wide', keys: [bob], offset: 1});
  assert.equal(decoder.decode(SLOTS.balancesAlice), undefined, 'balances is not in this layout');
  assert.equal(decoder.decode(storageAddress('allowances', [ALICE, '7'])), undefined, '7 is not a candidate key');
});

test('the decoder refuses layouts that would hash too many combinations', () => {
  const keys = Array.from({length: Math.ceil(MAX_KEY_COMBINATIONS ** (1 / 3)) + 1}, (_, i) => String(i));
  assert.throws(() => new StorageDecoder({triple: {keys: 3, slots: 1}}, keys), /"triple" needs \d+ key combinations/);
});
