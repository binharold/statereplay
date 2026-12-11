import {accountRef} from '../core/validation.mjs';
import {RevertReason, U128_MAX, allowanceKey} from './token.mjs';

/**
 * @typedef {import('./fixture.mjs').Allowance} Allowance
 * @typedef {{balances: Record<string, string>, allowances?: Allowance[]}} TokenState
 * @typedef {{name: string, keys: string[], data: string[]}} TokenEvent
 * @typedef {{status: 'OK', events: TokenEvent[]} | {status: 'REVERT', reason: string, events: []}} Receipt
 */

/**
 * An in-memory adapter that mirrors the Cairo token (`contracts/src/token_v1.cairo`): u128
 * amounts, the same revert reasons, all-or-nothing state changes, and receipts in the
 * same normalized shape the Starknet adapter produces.
 *
 * @param {TokenState} state
 * @returns {{
 *   read(probe: import('../core/replay.mjs').Probe): Promise<string>,
 *   execute(step: import('../core/replay.mjs').Step): Promise<Receipt>
 * }}
 */
export function createTokenModel({balances, allowances = []}) {
  /** @type {Map<string, bigint>} */
  const balanceOf = new Map(Object.entries(balances).map(([name, value]) => [name, BigInt(value)]));
  /** @type {Map<string, bigint>} */
  const allowanceOf = new Map(allowances.map(a => [allowanceKey(a.owner, a.spender), BigInt(a.amount)]));
  const supply = [...balanceOf.values()].reduce((sum, value) => sum + value, 0n);

  const balance = account => balanceOf.get(account) ?? 0n;
  const allowance = (owner, spender) => allowanceOf.get(allowanceKey(owner, spender)) ?? 0n;

  /**
   * Plans Cairo's `move_balance` without touching state, so a caller can commit only
   * after every check of the transaction has passed.
   * @returns {{error: string} | {apply: () => void}}
   */
  function planMove(from, to, amount) {
    const current = balance(from);
    if (current < amount) return {error: RevertReason.BALANCE};
    // The contract debits first and then reads the recipient, which matters when from === to.
    const debited = current - amount;
    const credited = (from === to ? debited : balance(to)) + amount;
    if (credited > U128_MAX) return {error: RevertReason.OVERFLOW};
    return {
      apply() {
        balanceOf.set(from, debited);
        balanceOf.set(to, credited);
      }
    };
  }

  /** @returns {Receipt} */
  const revert = reason => ({status: 'REVERT', reason, events: []});
  /** @returns {Receipt} */
  const emitted = (name, keys, amount) => ({status: 'OK', events: [{name, keys, data: [amount.toString()]}]});

  /** @type {Record<string, (args: string[]) => bigint>} */
  const reads = {
    balance_of: ([account]) => balance(account),
    allowance: ([owner, spender]) => allowance(owner, spender),
    total_supply: () => supply
  };

  /** @type {Record<string, (caller: string, args: string[]) => Receipt>} */
  const writes = {
    approve(caller, [spender, value]) {
      const amount = BigInt(value);
      allowanceOf.set(allowanceKey(caller, spender), amount);
      return emitted('Approval', [caller, spender], amount);
    },
    transfer(caller, [to, value]) {
      const amount = BigInt(value);
      const move = planMove(caller, to, amount);
      if ('error' in move) return revert(move.error);
      move.apply();
      return emitted('Transfer', [caller, to], amount);
    },
    transfer_from(caller, [from, to, value]) {
      const amount = BigInt(value);
      const approved = allowance(from, caller);
      if (approved < amount) return revert(RevertReason.ALLOWANCE);
      const move = planMove(from, to, amount);
      if ('error' in move) return revert(move.error);
      allowanceOf.set(allowanceKey(from, caller), approved - amount);
      move.apply();
      return emitted('Transfer', [from, to], amount);
    }
  };

  /** `@alice` → `alice`; amounts pass through. */
  const resolve = args => args.map(arg => accountRef(arg) ?? arg);

  return {
    async read({call, args}) {
      if (!Object.hasOwn(reads, call)) throw new Error(`Unknown read: ${call}`);
      return String(reads[call](resolve(args)));
    },
    async execute(step) {
      if (!('call' in step)) throw new Error(`The in-memory model does not support multicall steps (${step.id})`);
      const {call, caller, args} = step;
      if (!Object.hasOwn(writes, call)) throw new Error(`Unknown step: ${call}`);
      return writes[call](caller, resolve(args));
    }
  };
}

/**
 * The state a migration leaves behind, for the in-memory demo. `dropAllowances`
 * simulates a migration that copies balances but forgets the allowance map.
 *
 * @param {TokenState} state
 * @param {{dropAllowances?: boolean}} [options]
 * @returns {Required<TokenState>}
 */
export function migrateState({balances, allowances = []}, {dropAllowances = false} = {}) {
  return {
    balances: {...balances},
    allowances: allowances.map(a => ({...a, amount: dropAllowances ? '0' : a.amount}))
  };
}
