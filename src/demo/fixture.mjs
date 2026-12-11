import {readFile} from 'node:fs/promises';
import {INITIAL_PHASE, RECEIPT_ID} from '../core/replay.mjs';
import {
  InputError, accountRef, checkKeys, isAccountName, isLabel, isObject, parseAcceptedDiffs, parseIdentified, validator
} from '../core/validation.mjs';
import {TOKEN_READS, TOKEN_WRITES, U128_MAX, allowanceKey, allowancePairOf} from './token.mjs';

/**
 * @typedef {import('../core/replay.mjs').Probe} Probe
 * @typedef {import('../core/replay.mjs').Step} Step
 * @typedef {import('../core/replay.mjs').Gap} Gap
 * @typedef {import('../core/replay.mjs').AcceptedDiff} AcceptedDiff
 * @typedef {{owner: string, spender: string, amount: string}} Allowance
 *
 * @typedef {object} Fixture
 * @property {Record<string, string>} balances Account name → amount; the names are the inventory.
 * @property {Allowance[]} allowances
 * @property {(Probe | Gap)[]} probes
 * @property {(Step | Gap)[]} steps
 * @property {AcceptedDiff[]} acceptedDiffs
 *
 * @typedef {{inventory: Set<string>, allowancePairs: Set<string>}} Scope What the fixture describes.
 */

const KIND = 'fixture';
/** @type {import('../core/validation.mjs').Ensure} */
const ensure = validator(KIND);
const TOP_LEVEL_KEYS = ['$schema', 'balances', 'allowances', 'probes', 'steps', 'acceptedDiffs'];
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const AMOUNT_HINT = 'expected an unsigned decimal string that fits in u128';

/** @returns {value is string} */
const isAmount = value => typeof value === 'string' && DECIMAL.test(value) && BigInt(value) <= U128_MAX;

/**
 * Reads and validates a JSON fixture file.
 * @param {string | URL} path
 * @returns {Promise<Fixture>}
 */
export async function loadFixture(path) {
  const text = await readFile(path, 'utf8');
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new InputError(KIND, '$', `not valid JSON (${/** @type {Error} */ (error).message})`);
  }
  return parseFixture(data);
}

/**
 * Validates a demo fixture and normalizes it into a replay scenario for the in-memory
 * token. Account arguments are written `@alice`.
 *
 * Malformed input throws an {@link InputError}. Well-formed records that cannot be
 * observed faithfully (unsupported calls, accounts outside the inventory, unlisted
 * allowance pairs) become `{id, skip}` gaps, so the report shows them as NOT_CHECKED
 * instead of letting them pass silently.
 *
 * @param {unknown} data
 * @returns {Fixture}
 */
export function parseFixture(data) {
  ensure(isObject(data), '$', 'expected a JSON object');
  checkKeys(ensure, data, TOP_LEVEL_KEYS);

  const balances = parseBalances(data.balances);
  const allowances = parseAllowances(data.allowances ?? [], balances);
  /** @type {Scope} */
  const scope = {
    inventory: new Set(Object.keys(balances)),
    allowancePairs: new Set(allowances.map(a => allowanceKey(a.owner, a.spender)))
  };

  const probes = parseIdentified(ensure, data.probes, 'probes', [RECEIPT_ID],
    (row, path) => /** @type {Probe | Gap} */ (parseCall(row, path, scope, false)));
  const steps = parseIdentified(ensure, data.steps ?? [], 'steps', [INITIAL_PHASE],
    (row, path) => /** @type {Step | Gap} */ (parseCall(row, path, scope, true)));
  const acceptedDiffs = parseFixtureAcceptedDiffs(data.acceptedDiffs ?? [], probes, steps);
  return {balances, allowances, probes, steps, acceptedDiffs};
}

/** @returns {Record<string, string>} */
function parseBalances(balances) {
  ensure(isObject(balances), 'balances', 'expected an object of account name → amount');
  let supply = 0n;
  for (const [name, amount] of Object.entries(balances)) {
    ensure(isAccountName(name), `balances.${name}`, 'account names start with a letter and use [a-zA-Z0-9_-]');
    ensure(isAmount(amount), `balances.${name}`, AMOUNT_HINT);
    supply += BigInt(amount);
  }
  ensure(supply <= U128_MAX, 'balances', 'total supply exceeds u128');
  return {...balances};
}

/**
 * @param {unknown} rows
 * @param {Record<string, string>} balances
 * @returns {Allowance[]}
 */
function parseAllowances(rows, balances) {
  ensure(Array.isArray(rows), 'allowances', 'expected an array');
  const listed = account => typeof account === 'string' && Object.hasOwn(balances, account);
  const seen = new Set();
  return rows.map((row, index) => {
    const path = `allowances[${index}]`;
    ensure(isObject(row), path, 'expected {owner, spender, amount}');
    ensure(listed(row.owner), `${path}.owner`, 'expected an account listed in balances');
    ensure(listed(row.spender), `${path}.spender`, 'expected an account listed in balances');
    ensure(isAmount(row.amount), `${path}.amount`, AMOUNT_HINT);
    const key = allowanceKey(row.owner, row.spender);
    ensure(!seen.has(key), path, `duplicate allowance ${key}`);
    seen.add(key);
    return {owner: row.owner, spender: row.spender, amount: row.amount};
  });
}

/**
 * Parses a probe (`isStep` false) or a step. A record with `skip` is a known gap.
 * @param {Record<string, any>} row
 * @param {string} path
 * @param {Scope} scope
 * @param {boolean} isStep
 * @returns {Probe | Step | Gap}
 */
function parseCall(row, path, scope, isStep) {
  const {id} = row;
  if (Object.hasOwn(row, 'skip')) {
    ensure(isLabel(row.skip), `${path}.skip`, 'expected a non-empty reason');
    ensure(!Object.hasOwn(row, 'call'), path, 'a skipped record cannot also have a call');
    return {id, skip: row.skip};
  }
  const {call, args, caller} = row;
  ensure(isLabel(call), `${path}.call`, 'expected a non-empty string');
  ensure(Array.isArray(args) && args.every(arg => typeof arg === 'string'), `${path}.args`, 'expected an array of strings');
  if (isStep) ensure(isAccountName(caller), `${path}.caller`, 'expected an account name');

  const calls = isStep ? TOKEN_WRITES : TOKEN_READS;
  if (!calls.has(call)) return {id, skip: `Unsupported ${isStep ? 'step' : 'read'} "${call}".`};
  const arity = calls.get(call);
  ensure(args.length === arity, `${path}.args`, `${call} takes ${arity} argument(s), got ${args.length}`);

  const accountArgs = isStep ? args.slice(0, -1) : args;
  const accounts = accountArgs.map((arg, index) => {
    const name = accountRef(arg);
    ensure(name !== null, `${path}.args[${index}]`, `expected an account reference such as "@alice", got "${arg}"`);
    return name;
  });
  if (isStep) ensure(isAmount(args.at(-1)), `${path}.args[${args.length - 1}]`, AMOUNT_HINT);

  const record = isStep ? {id, caller, call, args} : {id, call, args};
  const pair = allowancePairOf({call, caller, args: accounts});
  return checkObservable(record, isStep ? [caller, ...accounts] : accounts, pair, scope);
}

/**
 * Returns the record, or a gap when it touches state the fixture does not describe.
 * @template {Probe | Step} T
 * @param {T} record
 * @param {string[]} accounts Every account the call names, caller included.
 * @param {[string, string] | null} pair The allowance entry the call reads or writes.
 * @param {Scope} scope
 * @returns {T | Gap}
 */
function checkObservable(record, accounts, pair, {inventory, allowancePairs}) {
  const outsider = accounts.find(account => !inventory.has(account));
  if (outsider !== undefined) {
    return {id: record.id, skip: `Account "${outsider}" is outside the fixture inventory.`};
  }
  if (pair && !allowancePairs.has(allowanceKey(...pair))) {
    return {id: record.id, skip: `Allowance ${allowanceKey(...pair)} is not listed in the fixture.`};
  }
  return record;
}

/**
 * @param {unknown} rows
 * @param {(Probe | Gap)[]} probes
 * @param {(Step | Gap)[]} steps
 * @returns {AcceptedDiff[]}
 */
function parseFixtureAcceptedDiffs(rows, probes, steps) {
  return parseAcceptedDiffs(ensure, rows, {
    phases: [INITIAL_PHASE, ...steps.map(step => step.id)],
    ids: [RECEIPT_ID, ...probes.map(probe => probe.id)]
  });
}
