import {mapConcurrent} from '../core/concurrency.mjs';
import {StorageDecoder, valueSlots} from './storage.mjs';
import {toDecimal, toHex} from './felt.mjs';

/**
 * The storage audit checks a migration slot by slot, without relying on getters:
 *
 * - **moves**: every non-zero entry of a `from` variable before the migration must hold
 *   the same value in its `to` variable afterwards, and every entry the migration wrote
 *   into a `to` variable must have such a source;
 * - **preservation**: every other decoded entry, and anything else the migration wrote,
 *   must keep its pre-migration value;
 * - **coverage**: slots that match no declared variable and candidate key are reported
 *   as NOT_CHECKED, so nothing written is silently ignored.
 */

export const STORAGE_PHASE = 'storage';
const SAMPLE_SIZE = 3;

/**
 * @typedef {import('./storage.mjs').StorageLayout} StorageLayout
 * @typedef {import('../core/replay.mjs').Audit} Audit
 * @typedef {import('../core/replay.mjs').Observation} Observation
 * @typedef {import('../core/replay.mjs').Gap} Gap
 * @typedef {{from: string, to: string}} StorageMove
 * @typedef {{variable: string, keys: string[], values: string[]}} Entry
 *
 * @typedef {object} StorageAuditInput
 * @property {StorageLayout} layout
 * @property {StorageMove[]} moves
 * @property {Map<string, string>} baseline Final storage before the migration: address → value.
 * @property {Map<string, string>} migrationWrites Slots the migration wrote: address → value.
 * @property {(address: string) => Promise<string>} readAfter Reads a slot on the migrated node.
 * @property {Iterable<string | bigint>} candidateKeys Felts that may appear as map keys.
 * @property {(felt: string) => string} label Display form of a felt (account names, hex, ...).
 * @property {number} [concurrency]
 */

/**
 * Groups decoded slots into entries (one per variable and keys) and collects the rest.
 * @param {Map<string, string>} slots
 * @param {StorageDecoder} decoder
 * @param {StorageLayout} layout
 */
function decodeAll(slots, decoder, layout) {
  /** @type {Map<string, Entry>} */
  const entries = new Map();
  /** @type {string[]} */
  const undecoded = [];
  for (const [address, value] of slots) {
    const slot = decoder.decode(address);
    if (!slot) {
      undecoded.push(address);
      continue;
    }
    const key = entryKey(slot.variable, slot.keys);
    if (!entries.has(key)) {
      entries.set(key, {variable: slot.variable, keys: slot.keys, values: Array(layout[slot.variable].slots).fill('0')});
    }
    /** @type {Entry} */ (entries.get(key)).values[slot.offset] = value;
  }
  return {entries, undecoded};
}

const entryKey = (variable, keys) => JSON.stringify([variable, keys]);
const isZero = values => values.every(value => value === '0');

/**
 * Orders entries the way the spec declares them: by variable in layout order, then by
 * keys in candidate order (accounts in spec order), whatever order the node used.
 * @param {StorageLayout} layout
 * @param {Iterable<string | bigint>} candidateKeys
 * @returns {(a: {variable: string, keys: string[]}, b: {variable: string, keys: string[]}) => number}
 */
function declaredOrder(layout, candidateKeys) {
  const variables = Object.keys(layout);
  /** @type {Map<string, number>} */
  const rank = new Map();
  for (const key of candidateKeys) {
    const decimal = toDecimal(key);
    if (!rank.has(decimal)) rank.set(decimal, rank.size);
  }
  return (a, b) => {
    const byVariable = variables.indexOf(a.variable) - variables.indexOf(b.variable);
    if (byVariable !== 0) return byVariable;
    for (let i = 0; i < a.keys.length; i++) {
      const byKey = (rank.get(a.keys[i]) ?? 0) - (rank.get(b.keys[i]) ?? 0);
      if (byKey !== 0) return byKey;
    }
    return 0;
  };
}

/**
 * @param {StorageAuditInput} input
 * @returns {Audit}
 */
export function storageAudit({layout, moves, baseline, migrationWrites, readAfter, candidateKeys, label, concurrency = 8}) {
  return {
    phase: STORAGE_PHASE,
    async run() {
      const candidates = [...candidateKeys];
      const decoder = new StorageDecoder(layout, candidates);
      const order = declaredOrder(layout, candidates);
      const before = decodeAll(baseline, decoder, layout);
      const written = decodeAll(migrationWrites, decoder, layout);
      const name = (variable, keys) => (keys.length ? `${variable}[${keys.map(label).join(',')}]` : variable);
      const show = values => (values.length === 1 ? label(values[0]) : values.map(label));
      const valueBefore = (variable, keys) => before.entries.get(entryKey(variable, keys))?.values
        ?? Array(layout[variable].slots).fill('0');

      /** @type {{id: string, beforeValues: string[], variable: string, keys: string[]}[]} */
      const comparisons = [];
      const involved = new Set(moves.flatMap(move => [move.from, move.to]));

      for (const {from, to} of moves) {
        const keySets = new Map();
        for (const entry of before.entries.values()) {
          if (entry.variable === from && !isZero(entry.values)) keySets.set(JSON.stringify(entry.keys), entry.keys);
        }
        for (const entry of written.entries.values()) {
          if (entry.variable === to) keySets.set(JSON.stringify(entry.keys), entry.keys);
        }
        const sorted = [...keySets.values()].sort((a, b) => order({variable: from, keys: a}, {variable: from, keys: b}));
        for (const keys of sorted) {
          comparisons.push({id: `${name(from, keys)} → ${name(to, keys)}`, beforeValues: valueBefore(from, keys), variable: to, keys});
        }
      }

      const preserved = new Map();
      for (const entry of [...before.entries.values(), ...written.entries.values()]) {
        if (!involved.has(entry.variable)) preserved.set(entryKey(entry.variable, entry.keys), entry);
      }
      for (const {variable, keys} of [...preserved.values()].sort(order)) {
        comparisons.push({id: name(variable, keys), beforeValues: valueBefore(variable, keys), variable, keys});
      }

      /** @type {(Observation | Gap)[]} */
      const observations = await mapConcurrent(comparisons, concurrency, async ({id, beforeValues, variable, keys}) => {
        const addresses = valueSlots(variable, keys, layout[variable].slots);
        const afterValues = await Promise.all(addresses.map(readAfter));
        return {id, before: show(beforeValues), after: show(afterValues)};
      });

      const gap = (id, addresses) => ({
        id,
        skip: `${addresses.length} slot(s) match no declared variable and candidate key: ` +
          `${addresses.slice(0, SAMPLE_SIZE).map(toHex).join(', ')}${addresses.length > SAMPLE_SIZE ? ', …' : ''}`
      });
      if (before.undecoded.length > 0) observations.push(gap('undecoded slots before migration', before.undecoded));
      if (written.undecoded.length > 0) observations.push(gap('undecoded slots written by migration', written.undecoded));

      const decodedShare = (total, undecoded) => `${total - undecoded.length}/${total}`;
      const notes = [
        `Storage: ${decodedShare(baseline.size, before.undecoded)} slots written before the migration decoded, ` +
        `${decodedShare(migrationWrites.size, written.undecoded)} slots written by it decoded; ` +
        `${comparisons.length} entries compared.`
      ];
      return {observations, notes};
    }
  };
}
