/** Field elements (felts) as written in specs and returned by nodes. */

/** The Stark field prime: every felt is smaller. */
export const FELT_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;

const DECIMAL = /^(0|[1-9][0-9]*)$/;
const HEX = /^0x[0-9a-fA-F]+$/;
const SHORT_STRING = /^'([\x20-\x7e]{0,31})'$/;

/** Canonical decimal form of a felt given as hex, decimal or bigint. */
export const toDecimal = felt => BigInt(felt).toString();

/** Canonical `0x` form of a felt given as hex, decimal or bigint. */
export const toHex = felt => `0x${BigInt(felt).toString(16)}`;

/**
 * Encodes an ASCII Cairo short string (at most 31 characters) as a felt.
 * @param {string} text
 */
export function encodeShortString(text) {
  let value = 0n;
  for (const character of text) value = value * 256n + BigInt(character.charCodeAt(0));
  return value;
}

/**
 * Parses a felt literal: decimal (`30`), hex (`0x1e`) or a quoted Cairo short string
 * (`'ADMIN'`). Returns its decimal form, or null when `text` is not a valid felt.
 * @param {unknown} text
 * @returns {string | null}
 */
export function parseFeltLiteral(text) {
  if (typeof text !== 'string') return null;
  let value;
  if (DECIMAL.test(text) || HEX.test(text)) {
    value = BigInt(text);
  } else {
    const shortString = text.match(SHORT_STRING);
    if (!shortString) return null;
    value = encodeShortString(shortString[1]);
  }
  return value < FELT_PRIME ? value.toString() : null;
}
