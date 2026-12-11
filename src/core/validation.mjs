import {RECEIPT_ID} from './replay.mjs';

/**
 * Small, dependency-free helpers for validating JSON input with precise error paths,
 * shared by the demo fixture and the Starknet rehearsal spec.
 */

/**
 * @typedef {import('./replay.mjs').AcceptedDiff} AcceptedDiff
 * @typedef {(condition: unknown, path: string, detail: string) => asserts condition} Ensure
 *   Throws an {@link InputError} at `path` unless `condition` holds. Callers must declare
 *   it with this type (`@type {Ensure}`) for TypeScript to narrow after a call.
 */

/** Invalid user input. `path` locates the problem, e.g. `steps[2].args[1]`. */
export class InputError extends Error {
  /**
   * @param {string} kind What was being read, e.g. "fixture" or "rehearsal spec".
   * @param {string} path
   * @param {string} detail
   */
  constructor(kind, path, detail) {
    super(`Invalid ${kind} at ${path}: ${detail}`);
    this.name = 'InputError';
    this.path = path;
  }
}

/** @returns {value is Record<string, any>} */
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @returns {value is string} */
export const isLabel = value => typeof value === 'string' && value.trim().length > 0;

const ACCOUNT_NAME = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

/** @returns {value is string} */
export const isAccountName = value => typeof value === 'string' && ACCOUNT_NAME.test(value);

/** Writing `@alice` in a call argument refers to the account named `alice`. */
export const ACCOUNT_REF = '@';

/**
 * The account name behind an `@name` reference, or null when `value` is not one.
 * @param {unknown} value
 * @returns {string | null}
 */
export function accountRef(value) {
  if (typeof value !== 'string' || !value.startsWith(ACCOUNT_REF)) return null;
  const name = value.slice(ACCOUNT_REF.length);
  return isAccountName(name) ? name : null;
}

/**
 * Returns an `ensure(condition, path, detail)` that throws a {@link InputError} of `kind`.
 * @param {string} kind
 * @returns {Ensure}
 */
export function validator(kind) {
  return (condition, path, detail) => {
    if (!condition) throw new InputError(kind, path, detail);
  };
}

/**
 * Validates an array of records that share an id namespace: each must be an object
 * with a unique, non-empty `id` that is not `reservedId`.
 * @template T
 * @param {Ensure} ensure
 * @param {unknown} rows
 * @param {string} listName
 * @param {readonly string[]} reservedIds
 * @param {(row: Record<string, any>, path: string) => T} parse
 * @returns {T[]}
 */
export function parseIdentified(ensure, rows, listName, reservedIds, parse) {
  ensure(Array.isArray(rows), listName, 'expected an array');
  const ids = new Set();
  return rows.map((row, index) => {
    const path = `${listName}[${index}]`;
    ensure(isObject(row), path, 'expected an object');
    ensure(isLabel(row.id), `${path}.id`, 'expected a non-empty string');
    ensure(!reservedIds.includes(row.id), `${path}.id`, `"${row.id}" is reserved`);
    ensure(!ids.has(row.id), `${path}.id`, `duplicate id "${row.id}"`);
    ids.add(row.id);
    return parse(row, path);
  });
}

/**
 * Rejects keys outside `allowed`, which catches typos such as `"step"` for `"steps"`.
 * @param {Ensure} ensure
 * @param {Record<string, unknown>} object
 * @param {readonly string[]} allowed
 * @param {string} [path]
 */
export function checkKeys(ensure, object, allowed, path = '') {
  for (const key of Object.keys(object)) {
    ensure(allowed.includes(key), path ? `${path}.${key}` : key, `unknown key (expected one of ${allowed.join(', ')})`);
  }
}

/**
 * Validates `acceptedDiffs` against the phases and check ids a run can produce.
 * Phases listed in `openPhases` accept any id (their ids are only known at run time).
 * @param {Ensure} check
 * @param {unknown} rows
 * @param {{phases: string[], ids: string[], openPhases?: string[]}} known
 * @returns {AcceptedDiff[]}
 */
export function parseAcceptedDiffs(check, rows, {phases, ids, openPhases = []}) {
  check(Array.isArray(rows), 'acceptedDiffs', 'expected an array');
  const allPhases = [...phases, ...openPhases];
  return rows.map((row, index) => {
    const path = `acceptedDiffs[${index}]`;
    check(isObject(row), path, 'expected {id, phase?, reason}');
    check(row.phase === undefined || allPhases.includes(row.phase), `${path}.phase`,
      `expected one of: ${allPhases.join(', ')}`);
    const open = openPhases.includes(row.phase);
    check(open ? isLabel(row.id) : ids.includes(row.id), `${path}.id`, `expected a probe id or "${RECEIPT_ID}"`);
    check(row.phase !== undefined || row.id !== RECEIPT_ID, `${path}.phase`, 'a receipt acceptance must name its step');
    check(isLabel(row.reason), `${path}.reason`, 'expected a non-empty explanation');
    const {phase, id, reason} = row;
    const entry = phase === undefined ? {id, reason} : {phase, id, reason};
    if (!Object.hasOwn(row, 'expected')) return entry;
    const {expected} = row;
    check(isObject(expected) && Object.hasOwn(expected, 'before') && Object.hasOwn(expected, 'after'),
      `${path}.expected`, 'expected both before and after values');
    checkKeys(check, expected, ['before', 'after'], `${path}.expected`);
    return {...entry, expected};
  });
}
