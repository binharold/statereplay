import {hash} from 'starknet';
import {invocationsOf} from '../core/replay.mjs';
import {accountRef} from '../core/validation.mjs';
import {toDecimal, toHex} from './felt.mjs';

/**
 * Adapter for a deployed Starknet contract, built on starknet.js. The caller supplies
 * the `RpcProvider` and `Account` instances.
 *
 * Values are normalized so that receipts compare like the in-memory model's:
 * - `@alice` in `args` becomes alice's address (`resolveArg` can add more references),
 *   and felts equal to an account address become the account name again;
 * - other felts become decimal strings;
 * - events become `{name, keys, data}`, named from the ABI when one is given, and only
 *   events emitted by the contract itself are kept (fee-token transfers are noise);
 * - a revert carries the innermost Cairo panic message, e.g. `ALLOWANCE`;
 * - a read the contract rejects (a panic, or an entrypoint the new class removed) is a
 *   value, `REVERT: <reason>`, so it shows up as a difference instead of aborting the
 *   run. Transport errors and unknown contracts still throw.
 */

/**
 * @typedef {import('../core/replay.mjs').Probe} Probe
 * @typedef {import('../core/replay.mjs').Step} Step
 * @typedef {{name: string, keys: string[], data: string[]}} NormalizedEvent
 * @typedef {{status: 'OK', events: NormalizedEvent[]} | {status: 'REVERT', reason?: string, events: []}} StarknetReceipt
 * @typedef {object} StarknetAdapter
 * @property {(probe: Probe) => Promise<string | string[]>} read
 * @property {(step: Step) => Promise<StarknetReceipt>} execute
 * @property {(felt: string | bigint) => string} label Display form: a known name, a decimal amount or hex.
 */

/** Felts at or above this bound are addresses or hashes rather than amounts. */
const HEX_DISPLAY_BOUND = 2n ** 128n;

/**
 * Decimal for amounts, `0x` hex for felts too large to be one (addresses, hashes).
 * @param {string | bigint} felt
 */
export const displayFelt = felt => (BigInt(felt) < HEX_DISPLAY_BOUND ? toDecimal(felt) : toHex(felt));

const DEFAULT_RESOURCE_BOUNDS = Object.freeze(Object.fromEntries(
  ['l1_gas', 'l2_gas', 'l1_data_gas'].map(kind => [kind, {max_amount: 10_000_000n, max_price_per_unit: 10_000_000_000n}])
));

/**
 * Extracts the innermost panic message from a revert trace. Cairo short-string panics
 * end the trace as `0x414c4c4f57414e4345 ('ALLOWANCE').`; anything else falls back to
 * the trace's last line.
 * @param {string | undefined} trace
 * @returns {string | undefined}
 */
export function revertReasonOf(trace) {
  if (typeof trace !== 'string' || trace.trim() === '') return undefined;
  const shortString = trace.match(/\('((?:[^'\\]|\\.)*)'\)\.?\s*$/);
  return shortString ? shortString[1] : trace.trim().split('\n').at(-1);
}

/** JSON-RPC error codes for calls the contract itself rejected. */
const ENTRYPOINT_NOT_FOUND = 21;
const CONTRACT_ERROR = 40;

/** Prefix of read results the contract rejected, e.g. `REVERT: BALANCE`. */
export const READ_REVERT_PREFIX = 'REVERT: ';

/**
 * Felts as text: printable short strings decode (`0x42414c414e4345` → `BALANCE`), the
 * rest stay hex.
 * @param {string} felt
 */
function feltText(felt) {
  let value = BigInt(felt);
  let text = '';
  while (value > 0n) {
    const code = Number(value & 0xffn);
    if (code < 0x20 || code > 0x7e) return toHex(felt);
    text = String.fromCharCode(code) + text;
    value >>= 8n;
  }
  return text === '' ? toHex(felt) : text;
}

/**
 * The panic data of a `starknet_call` contract error, as text. The innermost `error`
 * holds the panic felts, serialized as a JSON array.
 * @param {unknown} data
 * @returns {string}
 */
export function callErrorReason(data) {
  let error = /** @type {any} */ (data)?.revert_error;
  while (error && typeof error === 'object' && 'error' in error) error = error.error;
  if (typeof error !== 'string') return 'contract error';
  try {
    const felts = JSON.parse(error);
    if (Array.isArray(felts) && felts.length > 0 && felts.every(felt => typeof felt === 'string')) {
      return felts.map(feltText).join(', ');
    }
  } catch {
    // Not a felt array: fall through and report the message itself.
  }
  return error;
}

/**
 * The `REVERT: …` value for an error the contract raised, or null for anything else
 * (transport failures, unknown contracts), which must keep propagating.
 * @param {unknown} error
 * @returns {string | null}
 */
function readRevert(error) {
  const {code, baseError} = /** @type {any} */ (error) ?? {};
  if (code === ENTRYPOINT_NOT_FOUND) return `${READ_REVERT_PREFIX}entrypoint not found`;
  if (code === CONTRACT_ERROR) return `${READ_REVERT_PREFIX}${callErrorReason(baseError?.data)}`;
  return null;
}

/**
 * Maps event selectors (decimal) to variant names for every event enum in the ABI.
 * @param {string | readonly any[] | undefined} abi
 * @returns {Map<string, string>}
 */
export function eventNamesFromAbi(abi) {
  const entries = typeof abi === 'string' ? JSON.parse(abi) : abi ?? [];
  const names = new Map();
  for (const entry of entries) {
    if (entry.type !== 'event' || entry.kind !== 'enum') continue;
    for (const variant of entry.variants) {
      if (variant.kind === 'nested') names.set(toDecimal(hash.getSelectorFromName(variant.name)), variant.name);
    }
  }
  return names;
}

/**
 * @param {object} options
 * @param {import('starknet').ProviderInterface} options.provider
 * @param {Record<string, import('starknet').Account>} options.accounts Fixture name → account.
 * @param {string} options.address Contract address.
 * @param {string | readonly any[]} [options.abi] Contract ABI, used to name events.
 * @param {(arg: string) => string} [options.resolveArg] Turns a spec argument into calldata.
 *   Defaults to resolving `@name` account references and passing anything else through.
 * @param {Record<string, string>} [options.names] Extra decimal felt → display name entries.
 * @param {object} [options.resourceBounds] Transaction resource bounds (Devnet-friendly default).
 * @param {number} [options.retryInterval] Receipt polling interval in milliseconds.
 * @returns {StarknetAdapter}
 */
export function createStarknetAdapter({
  provider,
  accounts,
  address,
  abi,
  resolveArg,
  names = {},
  resourceBounds = DEFAULT_RESOURCE_BOUNDS,
  retryInterval = 50
}) {
  const contract = toDecimal(address);
  const eventNames = eventNamesFromAbi(abi);
  const accountOf = name => (Object.hasOwn(accounts, name) ? accounts[name] : undefined);
  /** @type {Map<string, string>} */
  const nameOf = new Map(Object.entries(names));
  for (const [name, account] of Object.entries(accounts)) nameOf.set(toDecimal(account.address), name);

  const resolve = resolveArg ?? (arg => {
    const name = accountRef(arg);
    if (name === null) return arg;
    const account = accountOf(name);
    if (!account) throw new Error(`Unknown account reference: ${arg}`);
    return account.address;
  });
  const calldata = args => args.map(resolve);
  /** @param {string | bigint} felt */
  const label = felt => nameOf.get(toDecimal(felt)) ?? displayFelt(felt);
  const eventName = selector => {
    if (selector === undefined) return '(anonymous)';
    return eventNames.get(toDecimal(selector)) ?? toHex(selector);
  };
  const normalizeEvent = ({keys: [selector, ...keys], data}) => ({
    name: eventName(selector),
    keys: keys.map(label),
    data: data.map(label)
  });

  return {
    label,

    async read({call, args}) {
      let result;
      try {
        result = await provider.callContract({contractAddress: address, entrypoint: call, calldata: calldata(args)});
      } catch (error) {
        const revert = readRevert(error);
        if (revert === null) throw error;
        return revert;
      }
      if (!Array.isArray(result) || result.length === 0) throw new Error(`Empty response from ${call}`);
      return result.length === 1 ? label(result[0]) : result.map(label);
    },

    async execute(step) {
      const account = accountOf(step.caller);
      if (!account) throw new Error(`Unknown caller: ${step.caller}`);
      const invocations = invocationsOf(step);
      const call = invocations.map(invocation => invocation.call).join(' + ');
      const {transaction_hash: transactionHash} = await account.execute(
        invocations.map(invocation => (
          {contractAddress: address, entrypoint: invocation.call, calldata: calldata(invocation.args)}
        )),
        {resourceBounds, tip: 0}
      );
      const receipt = /** @type {any} */ (await provider.waitForTransaction(transactionHash, {retryInterval}));
      if (receipt.isReverted()) {
        const reason = revertReasonOf(receipt.revert_reason);
        return reason === undefined ? {status: 'REVERT', events: []} : {status: 'REVERT', reason, events: []};
      }
      if (!receipt.isSuccess()) throw new Error(`Unexpected receipt for ${call} (${transactionHash})`);
      const events = receipt.events
        .filter(event => toDecimal(event.from_address) === contract)
        .map(normalizeEvent);
      return {status: 'OK', events};
    }
  };
}
