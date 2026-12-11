import {hash} from 'starknet';
import {toDecimal} from './felt.mjs';

/**
 * Starknet storage addressing, as Cairo computes it:
 *
 *   variable        sn_keccak(name)
 *   map[k1]...[kn]  pedersen(...pedersen(sn_keccak(name), k1)..., kn)
 *
 * reduced modulo 2^251 - 256 (`storage_base_address_from_felt252`). A value wider than
 * one felt (u256, structs) occupies consecutive slots from that base address.
 */

export const STORAGE_ADDRESS_BOUND = 2n ** 251n - 256n;

/** Upper bound on key combinations the decoder will hash, to fail fast on huge layouts. */
export const MAX_KEY_COMBINATIONS = 200_000;

/**
 * @typedef {{keys: number, slots: number}} VariableLayout
 *   `keys`: how many keys index the variable (0 for a plain variable, 2 for
 *   `Map<(A, B), V>`); `slots`: felts per value (1 for u128/felt/address, 2 for u256).
 * @typedef {Record<string, VariableLayout>} StorageLayout
 * @typedef {{variable: string, keys: string[], offset: number}} DecodedSlot
 */

/**
 * Base storage address of a variable, or of the map entry at `keys`.
 * @param {string} variable
 * @param {readonly (string | bigint)[]} [keys]
 * @returns {bigint}
 */
export function storageAddress(variable, keys = []) {
  let address = BigInt(hash.starknetKeccak(variable));
  for (const key of keys) address = BigInt(hash.computePedersenHash(address, key));
  return address % STORAGE_ADDRESS_BOUND;
}

/**
 * The slots holding a value: its base address and the following `slots - 1` addresses.
 * @param {string} variable
 * @param {readonly (string | bigint)[]} keys
 * @param {number} slots
 * @returns {string[]} Decimal addresses.
 */
export function valueSlots(variable, keys, slots) {
  const base = storageAddress(variable, keys);
  return Array.from({length: slots}, (_, offset) => (base + BigInt(offset)).toString());
}

/**
 * Every combination of `arity` items from `items`, in order (the cartesian power).
 * @param {readonly string[]} items
 * @param {number} arity
 * @returns {string[][]}
 */
function combinations(items, arity) {
  /** @type {string[][]} */
  let result = [[]];
  for (let i = 0; i < arity; i++) result = result.flatMap(prefix => items.map(item => [...prefix, item]));
  return result;
}

/**
 * Recovers `variable[keys]` from raw storage addresses by precomputing the address of
 * every declared variable for every combination of candidate keys. Storage keys are
 * hashes, so a slot can only be decoded when its keys are among the candidates.
 */
export class StorageDecoder {
  /** @type {Map<string, DecodedSlot>} */
  #index = new Map();

  /**
   * @param {StorageLayout} layout
   * @param {Iterable<string | bigint>} candidateKeys Felts that may appear as map keys.
   */
  constructor(layout, candidateKeys) {
    const candidates = [...new Set([...candidateKeys].map(toDecimal))];
    for (const [variable, {keys: arity, slots}] of Object.entries(layout)) {
      const count = candidates.length ** arity;
      if (count > MAX_KEY_COMBINATIONS) {
        throw new Error(`storage variable "${variable}" needs ${count} key combinations; ` +
          `limit the candidate keys (currently ${candidates.length}) or the variable's key count`);
      }
      for (const keys of combinations(candidates, arity)) {
        valueSlots(variable, keys, slots).forEach((address, offset) => {
          this.#index.set(address, {variable, keys, offset});
        });
      }
    }
  }

  /**
   * @param {string | bigint} address
   * @returns {DecodedSlot | undefined}
   */
  decode(address) {
    return this.#index.get(toDecimal(address));
  }
}
