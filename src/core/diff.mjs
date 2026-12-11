import {isDeepStrictEqual} from 'node:util';

/** Marks a key that exists on only one side. */
export const ABSENT = Symbol('absent');

const PREVIEW_LIMIT = 60;

/**
 * @typedef {{path: string, before: unknown, after: unknown}} Change
 */

/** @returns {value is Record<string, unknown>} */
const isPlainObject = value =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const childPath = (path, key) => {
  const segment = IDENTIFIER.test(key) ? key : `[${JSON.stringify(key)}]`;
  if (path === '' || segment.startsWith('[')) return path + segment;
  return `${path}.${segment}`;
};

/**
 * Lists the innermost differences between two JSON-like values. Objects are compared
 * key by key and arrays of equal length item by item; anything else that differs is
 * reported whole.
 * @param {unknown} before
 * @param {unknown} after
 * @param {string} [path]
 * @returns {Change[]}
 */
export function changesBetween(before, after, path = '') {
  if (isDeepStrictEqual(before, after)) return [];
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    const side = (object, key) => (Object.hasOwn(object, key) ? object[key] : ABSENT);
    return keys.flatMap(key => changesBetween(side(before, key), side(after, key), childPath(path, key)));
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    return before.flatMap((item, index) => changesBetween(item, after[index], `${path}[${index}]`));
  }
  return [{path, before, after}];
}

/**
 * Short, single-line rendering of a value for reports.
 * @param {unknown} value
 */
export function preview(value) {
  if (value === ABSENT) return '(absent)';
  const json = JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) ?? String(value);
  if (json.length <= PREVIEW_LIMIT) return json;
  if (Array.isArray(value)) return `[${count(value.length, 'item')}]`;
  if (isPlainObject(value)) return `{${count(Object.keys(value).length, 'key')}}`;
  return `${json.slice(0, PREVIEW_LIMIT - 1)}…`;
}

/**
 * Describes how `after` differs from `before`, e.g.
 * `status: "OK" → "REVERT"; reason: (absent) → "ALLOWANCE"`.
 * @param {unknown} before
 * @param {unknown} after
 */
export function describeChange(before, after) {
  return changesBetween(before, after)
    .map(change => `${change.path ? `${change.path}: ` : ''}${preview(change.before)} → ${preview(change.after)}`)
    .join('; ');
}
