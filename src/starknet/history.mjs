import {mapConcurrent} from '../core/concurrency.mjs';
import {toDecimal} from './felt.mjs';

/**
 * @typedef {object} ContractHistory
 * @property {Map<string, string>} writes Storage address → last value written in the range (decimal).
 * @property {string | null} replacedClass Class hash the contract ended up with, if replaced in the range.
 * @property {number} blocks Number of blocks scanned.
 */

/**
 * Reads a contract's storage writes and class replacements over a block range from the
 * node's state updates. Every slot the contract ever wrote is listed, which is what lets
 * the storage audit measure coverage instead of guessing it.
 *
 * Intended for local nodes: it requests one state update per block.
 *
 * @param {Pick<import('starknet').ProviderInterface, 'getStateUpdate'>} provider
 * @param {string} address
 * @param {{fromBlock: number, toBlock: number, concurrency?: number}} range Inclusive bounds.
 * @returns {Promise<ContractHistory>}
 */
export async function contractHistory(provider, address, {fromBlock, toBlock, concurrency = 8}) {
  const contract = toDecimal(address);
  const blocks = Array.from({length: Math.max(0, toBlock - fromBlock + 1)}, (_, i) => fromBlock + i);
  const updates = await mapConcurrent(blocks, concurrency, block => provider.getStateUpdate(block));

  /** @type {Map<string, string>} */
  const writes = new Map();
  let replacedClass = null;
  for (const update of updates) {
    const diff = /** @type {any} */ (update).state_diff;
    for (const {address: owner, storage_entries: entries} of diff.storage_diffs ?? []) {
      if (toDecimal(owner) !== contract) continue;
      for (const {key, value} of entries) writes.set(toDecimal(key), toDecimal(value));
    }
    for (const replaced of diff.replaced_classes ?? []) {
      if (toDecimal(replaced.contract_address) === contract) replacedClass = replaced.class_hash;
    }
  }
  return {writes, replacedClass, blocks: blocks.length};
}
