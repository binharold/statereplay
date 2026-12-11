/**
 * Minimal ANSI styling for terminal reports. Every style is the identity function when
 * colors are off, so renderers never branch on it.
 */

const CODES = /** @type {const} */ ({
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  cyan: [36, 39]
});

/** @typedef {Record<keyof typeof CODES, (text: string) => string>} Style */

/**
 * @param {boolean} enabled
 * @returns {Style}
 */
export function createStyle(enabled) {
  const entries = Object.entries(CODES).map(([name, [open, close]]) =>
    [name, enabled ? text => `\x1b[${open}m${text}\x1b[${close}m` : text => text]);
  return /** @type {Style} */ (Object.fromEntries(entries));
}

/**
 * Whether to color output written to `stream`, following the NO_COLOR and FORCE_COLOR
 * conventions (https://no-color.org).
 * @param {{isTTY?: boolean}} stream
 * @param {Record<string, string | undefined>} env
 */
export function colorEnabled(stream, env) {
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== '0';
  return Boolean(stream.isTTY) && env.TERM !== 'dumb';
}
