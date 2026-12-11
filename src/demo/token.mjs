/**
 * The call surface shared by the fixture validator, the in-memory model and the
 * Cairo token in `contracts/src/` (TokenV1, and TokenV2 once migrated).
 */

/** Largest value a Cairo `u128` can hold; the token stores every amount as u128. */
export const U128_MAX = (1n << 128n) - 1n;

/** Read-only calls → argument count. */
export const TOKEN_READS = new Map([
  ['balance_of', 1],
  ['allowance', 2],
  ['total_supply', 0]
]);

/** State-changing calls → argument count. The last argument is always the amount. */
export const TOKEN_WRITES = new Map([
  ['transfer', 2],
  ['approve', 2],
  ['transfer_from', 3]
]);

/**
 * Revert reasons the contract can produce. `u128_add Overflow` is Cairo's own panic,
 * unreachable while the total supply fits in u128.
 */
export const RevertReason = Object.freeze({
  ALLOWANCE: 'ALLOWANCE',
  BALANCE: 'BALANCE',
  OVERFLOW: 'u128_add Overflow'
});

/** Canonical key of an allowance entry. */
export const allowanceKey = (owner, spender) => `${owner}:${spender}`;

/**
 * The allowance entry a call reads or writes, as `[owner, spender]`, or null.
 * `args` holds account names (references already resolved).
 * @param {{call: string, caller?: string, args: string[]}} call
 * @returns {[string, string] | null}
 */
export function allowancePairOf({call, caller, args}) {
  switch (call) {
    case 'allowance': return [args[0], args[1]];
    case 'approve': return [/** @type {string} */ (caller), args[0]];
    case 'transfer_from': return [args[0], /** @type {string} */ (caller)];
    default: return null;
  }
}
