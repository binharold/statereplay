/**
 * Seeded random token scenarios for property tests and the Devnet differential run.
 * A failing seed reproduces exactly, so it can be pasted into a regression test.
 */

/** The fully known starting state of the Cairo fixture after its seed approval. */
export const FUZZ_STATE = Object.freeze({
  balances: Object.freeze({alice: '100', bob: '0', carol: '0'}),
  allowances: Object.freeze([Object.freeze({owner: 'alice', spender: 'bob', amount: '30'})])
});

const CALLS = ['transfer', 'approve', 'transfer_from'];

/**
 * Mulberry32: a tiny, fast PRNG with good enough spread for test generation.
 * @param {number} seed
 * @returns {() => number} Uniform numbers in [0, 1).
 */
export function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ref = account => `@${account}`;

/**
 * Every read the token supports, for every account and account pair, so the whole
 * state is observed in each phase.
 * @param {readonly string[]} accounts
 * @returns {import('../core/replay.mjs').Probe[]}
 */
export function fullStateProbes(accounts) {
  return [
    ...accounts.map(account => ({id: `balance(${account})`, call: 'balance_of', args: [ref(account)]})),
    ...accounts.flatMap(owner => accounts.map(spender => ({
      id: `allowance(${owner},${spender})`,
      call: 'allowance',
      args: [ref(owner), ref(spender)]
    }))),
    {id: 'total_supply()', call: 'total_supply', args: []}
  ];
}

/**
 * Random steps over the accounts of `state`. Amounts are skewed towards small values
 * so that successes and every revert reason all show up regularly.
 *
 * @param {object} options
 * @param {number} options.seed
 * @param {number} [options.length] Number of steps.
 * @param {{balances: Readonly<Record<string, string>>}} [options.state]
 * @param {number} [options.maxAmount]
 * @returns {import('../core/replay.mjs').Step[]}
 */
export function randomSteps({seed, length = 20, state = FUZZ_STATE, maxAmount = 120}) {
  const random = prng(seed);
  const accounts = Object.keys(state.balances);
  const pick = list => list[Math.floor(random() * list.length)];
  const amount = () => String(Math.floor(random() ** 2 * (maxAmount + 1)));

  return Array.from({length}, (_, index) => {
    const call = pick(CALLS);
    const caller = pick(accounts);
    const parties = call === 'transfer_from' ? [pick(accounts), pick(accounts)] : [pick(accounts)];
    const value = amount();
    return {
      id: `#${index + 1} ${caller}.${call}(${[...parties, value].join(',')})`,
      caller,
      call,
      args: [...parties.map(ref), value]
    };
  });
}
