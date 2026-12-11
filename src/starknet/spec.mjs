import {readFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {INITIAL_PHASE, RECEIPT_ID, invocationsOf} from '../core/replay.mjs';
import {
  InputError, accountRef, checkKeys, isAccountName, isLabel, isObject, parseAcceptedDiffs, parseIdentified, validator
} from '../core/validation.mjs';
import {parseFeltLiteral} from './felt.mjs';
import {STORAGE_PHASE} from './storage-audit.mjs';

/**
 * A rehearsal spec describes a migration runbook declaratively: which classes to
 * declare, how to deploy and populate the contract, one or more migration plans, and
 * the probes, steps and storage layout used to compare each plan against the baseline.
 *
 * Arguments are felts (`30`, `0x1e`, `'ADMIN'`) or references: `@alice` (an account),
 * `$contract` (the deployed contract) and `$class:TokenV2` (a declared class hash).
 * A transaction is either one call, `{caller, call, args}`, or a multicall that
 * succeeds or reverts as a whole, `{caller, calls: [{call, args}, ...]}`.
 */

/**
 * @typedef {import('../core/replay.mjs').Probe} Probe
 * @typedef {import('../core/replay.mjs').Step} Step
 * @typedef {import('../core/replay.mjs').Gap} Gap
 * @typedef {import('../core/replay.mjs').AcceptedDiff} AcceptedDiff
 * @typedef {import('./storage.mjs').StorageLayout} StorageLayout
 * @typedef {import('./storage-audit.mjs').StorageMove} StorageMove
 *
 * @typedef {object} RehearsalSpec
 * @property {string[]} accounts Names bound, in order, to the node's predeployed accounts.
 * @property {Record<string, string>} contracts Contract name → artifact path prefix (absolute).
 * @property {{contract: string, caller: string, constructor: string[]}} deploy
 * @property {Step[]} setup Calls that build the pre-migration state; each must succeed.
 * @property {Record<string, Step[]>} plans Migration runbooks; each step must succeed.
 * @property {(Probe | Gap)[]} probes
 * @property {(Step | Gap)[]} steps
 * @property {{layout: StorageLayout, moves: StorageMove[], keys: string[]} | null} storage
 * @property {AcceptedDiff[]} acceptedDiffs
 */

const KIND = 'rehearsal spec';
/** @type {import('../core/validation.mjs').Ensure} */
const ensure = validator(KIND);

/** Phase of the plan's own transactions: each must succeed. */
export const MIGRATION_PHASE = 'migration';
const RESERVED_PHASES = [MIGRATION_PHASE, STORAGE_PHASE, INITIAL_PHASE];
/** Plan transactions are numbered `#1 …`, so their in-flight phases start with this. */
const IN_FLIGHT_PREFIX = 'after #';

/**
 * Phase of the probes read right after a plan transaction that is not the plan's last,
 * i.e. while the migration is in flight: `after #1 upgrade`.
 * @param {Step} step A plan transaction.
 */
export const inFlightPhase = step => `after ${step.id}`;
const MAX_MULTICALL = 32;

const TOP_LEVEL_KEYS = ['$schema', 'accounts', 'contracts', 'deploy', 'setup', 'plans', 'probes', 'steps', 'storage', 'acceptedDiffs'];
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_ACCOUNTS = 10;
const MAX_KEYS = 3;
const MAX_SLOTS = 16;

export const CONTRACT_REF = '$contract';
export const CLASS_REF_PREFIX = '$class:';

/**
 * Reads and validates a spec file. Artifact paths are resolved against its directory.
 * @param {string | URL} path
 * @returns {Promise<RehearsalSpec>}
 */
export async function loadSpec(path) {
  const file = path instanceof URL ? fileURLToPath(path) : path;
  const text = await readFile(file, 'utf8');
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new InputError(KIND, '$', `not valid JSON (${/** @type {Error} */ (error).message})`);
  }
  return parseSpec(data, {baseDir: dirname(resolve(file))});
}

/**
 * @param {unknown} data
 * @param {{baseDir?: string}} [options] Directory relative artifact paths start from.
 * @returns {RehearsalSpec}
 */
export function parseSpec(data, {baseDir = process.cwd()} = {}) {
  ensure(isObject(data), '$', 'expected a JSON object');
  checkKeys(ensure, data, TOP_LEVEL_KEYS);

  const accounts = parseAccounts(data.accounts);
  const contracts = parseContracts(data.contracts, baseDir);
  const scope = {accounts, contracts: Object.keys(contracts)};
  const deploy = parseDeploy(data.deploy, scope);
  const setup = parseCalls(data.setup ?? [], 'setup', scope);
  const plans = parsePlans(data.plans, scope);

  const probes = parseIdentified(ensure, data.probes, 'probes', [RECEIPT_ID], (row, path) => parseProbe(row, path, scope));
  const steps = parseIdentified(ensure, data.steps ?? [], 'steps', RESERVED_PHASES,
    (row, path) => parseStep(row, path, scope));
  const storage = data.storage === undefined ? null : parseStorage(data.storage, scope);
  const inFlightPhases = Object.values(plans).flatMap(plan => plan.slice(0, -1).map(inFlightPhase));
  const acceptedDiffs = parseAcceptedDiffs(ensure, data.acceptedDiffs ?? [], {
    phases: [...new Set([...inFlightPhases, INITIAL_PHASE, ...steps.map(step => step.id)])],
    ids: [RECEIPT_ID, ...probes.map(probe => probe.id)],
    openPhases: [MIGRATION_PHASE, ...(storage ? [STORAGE_PHASE] : [])]
  });
  return {accounts, contracts, deploy, setup, plans, probes, steps, storage, acceptedDiffs};
}

/** @returns {string[]} */
function parseAccounts(accounts) {
  ensure(Array.isArray(accounts) && accounts.length > 0, 'accounts', 'expected a non-empty array of account names');
  ensure(accounts.length <= MAX_ACCOUNTS, 'accounts', `at most ${MAX_ACCOUNTS} accounts are supported`);
  accounts.forEach((name, index) => ensure(isAccountName(name), `accounts[${index}]`, 'expected an account name such as "alice"'));
  ensure(new Set(accounts).size === accounts.length, 'accounts', 'duplicate account name');
  return [...accounts];
}

/** @returns {Record<string, string>} */
function parseContracts(contracts, baseDir) {
  ensure(isObject(contracts) && Object.keys(contracts).length > 0, 'contracts',
    'expected an object of contract name → artifact path prefix');
  return Object.fromEntries(Object.entries(contracts).map(([name, prefix]) => {
    ensure(IDENTIFIER.test(name), `contracts.${name}`, 'contract names are identifiers');
    ensure(isLabel(prefix), `contracts.${name}`, 'expected a path such as "contracts/target/dev/pkg_Token"');
    return [name, resolve(baseDir, prefix)];
  }));
}

function parseDeploy(deploy, scope) {
  ensure(isObject(deploy), 'deploy', 'expected {contract, caller, constructor}');
  checkKeys(ensure, deploy, ['contract', 'caller', 'constructor'], 'deploy');
  ensure(scope.contracts.includes(deploy.contract), 'deploy.contract', 'expected a name from contracts');
  ensure(scope.accounts.includes(deploy.caller), 'deploy.caller', 'expected a name from accounts');
  const constructorArgs = parseArgs(deploy.constructor ?? [], 'deploy.constructor', scope);
  constructorArgs.forEach((arg, index) => ensure(arg !== CONTRACT_REF, `deploy.constructor[${index}]`,
    `${CONTRACT_REF} does not exist yet while the constructor runs`));
  return {contract: deploy.contract, caller: deploy.caller, constructor: constructorArgs};
}

/**
 * Validates an argument list: felt literals and references to declared names only.
 * @returns {string[]}
 */
function parseArgs(args, path, {accounts, contracts}) {
  ensure(Array.isArray(args), path, 'expected an array');
  return args.map((arg, index) => {
    const at = `${path}[${index}]`;
    ensure(typeof arg === 'string', at, 'expected a string (numbers lose precision in JSON)');
    const account = accountRef(arg);
    if (account !== null) {
      ensure(accounts.includes(account), at, `unknown account "${account}"`);
    } else if (arg.startsWith(CLASS_REF_PREFIX)) {
      ensure(contracts.includes(arg.slice(CLASS_REF_PREFIX.length)), at, 'expected $class: followed by a name from contracts');
    } else {
      ensure(arg === CONTRACT_REF || parseFeltLiteral(arg) !== null, at,
        `expected a felt (decimal, 0x hex or 'short string'), @account, ${CONTRACT_REF} or ${CLASS_REF_PREFIX}Name`);
    }
    return arg;
  });
}

/** @returns {{call: string, args: string[]}} */
function parseInvocation(row, path, scope) {
  ensure(typeof row.call === 'string' && IDENTIFIER.test(row.call), `${path}.call`, 'expected an entrypoint name');
  return {call: row.call, args: parseArgs(row.args ?? [], `${path}.args`, scope)};
}

/**
 * A transaction: `{caller, call, args}` or the multicall `{caller, calls}`.
 * @param {Record<string, any>} row
 * @param {string} path
 * @param {object} scope
 * @param {string[]} keys Keys besides the call fields, such as `id`.
 * @param {(step: {caller: string} & ({call: string} | {calls: {call: string}[]})) => string} idOf
 * @returns {Step}
 */
function parseTransaction(row, path, scope, keys, idOf) {
  ensure(isObject(row), path, 'expected {caller, call, args} or {caller, calls}');
  const multicall = Object.hasOwn(row, 'calls');
  checkKeys(ensure, row, [...keys, 'caller', ...(multicall ? ['calls'] : ['call', 'args'])], path);
  ensure(scope.accounts.includes(row.caller), `${path}.caller`, 'expected a name from accounts');
  if (!multicall) {
    const step = {caller: row.caller, ...parseInvocation(row, path, scope)};
    return {id: idOf(step), ...step};
  }
  ensure(Array.isArray(row.calls) && row.calls.length > 0 && row.calls.length <= MAX_MULTICALL, `${path}.calls`,
    `expected 1 to ${MAX_MULTICALL} calls`);
  const calls = row.calls.map((invocation, index) => {
    const at = `${path}.calls[${index}]`;
    ensure(isObject(invocation), at, 'expected {call, args}');
    checkKeys(ensure, invocation, ['call', 'args'], at);
    return parseInvocation(invocation, at, scope);
  });
  return {id: idOf({caller: row.caller, calls}), caller: row.caller, calls};
}

/** Unnamed transactions (setup and plans) are numbered and named after their calls. */
function parseCalls(rows, listName, scope) {
  ensure(Array.isArray(rows), listName, 'expected an array');
  return rows.map((row, index) => parseTransaction(row, `${listName}[${index}]`, scope, [],
    step => `#${index + 1} ${invocationsOf(/** @type {Step} */ (step)).map(({call}) => call).join(' + ')}`));
}

function parsePlans(plans, scope) {
  ensure(isObject(plans) && Object.keys(plans).length > 0, 'plans', 'expected an object of plan name → calls');
  return Object.fromEntries(Object.entries(plans).map(([name, calls]) => {
    ensure(isLabel(name), `plans.${name}`, 'plan names cannot be blank');
    const parsed = parseCalls(calls, `plans.${name}`, scope);
    ensure(parsed.length > 0, `plans.${name}`, 'a plan needs at least one call');
    return [name, parsed];
  }));
}

/** @returns {Probe | Gap} */
function parseProbe(row, path, scope) {
  if (Object.hasOwn(row, 'skip')) return parseGap(row, path);
  checkKeys(ensure, row, ['id', 'call', 'args'], path);
  ensure(typeof row.call === 'string' && IDENTIFIER.test(row.call), `${path}.call`, 'expected an entrypoint name');
  return {id: row.id, call: row.call, args: parseArgs(row.args ?? [], `${path}.args`, scope)};
}

/** @returns {Step | Gap} */
function parseStep(row, path, scope) {
  ensure(!row.id.startsWith(IN_FLIGHT_PREFIX), `${path}.id`, `ids starting with "${IN_FLIGHT_PREFIX}" are reserved`);
  if (Object.hasOwn(row, 'skip')) return parseGap(row, path);
  return parseTransaction(row, path, scope, ['id'], () => row.id);
}

/** @returns {Gap} */
function parseGap(row, path) {
  checkKeys(ensure, row, ['id', 'skip'], path);
  ensure(isLabel(row.skip), `${path}.skip`, 'expected a non-empty reason');
  return {id: row.id, skip: row.skip};
}

function parseStorage(storage, scope) {
  ensure(isObject(storage), 'storage', 'expected {variables, moves?, keys?}');
  checkKeys(ensure, storage, ['variables', 'moves', 'keys'], 'storage');
  ensure(isObject(storage.variables) && Object.keys(storage.variables).length > 0, 'storage.variables',
    'expected an object of variable name → key count or {keys, slots}');

  /** @type {StorageLayout} */
  const layout = {};
  for (const [variable, shape] of Object.entries(storage.variables)) {
    const path = `storage.variables.${variable}`;
    ensure(IDENTIFIER.test(variable), path, 'variable names are Cairo identifiers');
    const {keys, slots = 1} = typeof shape === 'number' ? {keys: shape} : isObject(shape) ? shape : {};
    if (isObject(shape)) checkKeys(ensure, shape, ['keys', 'slots'], path);
    ensure(Number.isInteger(keys) && keys >= 0 && keys <= MAX_KEYS, path, `expected a key count from 0 to ${MAX_KEYS}`);
    ensure(Number.isInteger(slots) && slots >= 1 && slots <= MAX_SLOTS, path, `expected a slot count from 1 to ${MAX_SLOTS}`);
    layout[variable] = {keys, slots};
  }

  ensure(Array.isArray(storage.moves ?? []), 'storage.moves', 'expected an array');
  const used = new Set();
  const moves = (storage.moves ?? []).map((move, index) => {
    const path = `storage.moves[${index}]`;
    ensure(isObject(move), path, 'expected {from, to}');
    checkKeys(ensure, move, ['from', 'to'], path);
    for (const side of ['from', 'to']) {
      ensure(Object.hasOwn(layout, move[side]), `${path}.${side}`, 'expected a variable from storage.variables');
      ensure(!used.has(move[side]), `${path}.${side}`, `"${move[side]}" already takes part in another move`);
      used.add(move[side]);
    }
    const [from, to] = [layout[move.from], layout[move.to]];
    ensure(from.keys === to.keys && from.slots === to.slots, path, 'both variables need the same key and slot counts');
    return {from: move.from, to: move.to};
  });

  const keys = parseArgs(storage.keys ?? [], 'storage.keys', scope);
  return {layout, moves, keys};
}
