import {isDeepStrictEqual} from 'node:util';
import {mapConcurrent} from './concurrency.mjs';

/** Phase of the probes read right after migration, before any step is replayed. */
export const INITIAL_PHASE = 'after-migration';

/** Check id of a replayed step's receipt. */
export const RECEIPT_ID = 'receipt';

export const Status = /** @type {const} */ ({
  PASS: 'PASS',
  DIFF: 'DIFF',
  ACCEPTED: 'ACCEPTED',
  NOT_CHECKED: 'NOT_CHECKED'
});
Object.freeze(Status);

export const COVERAGE_NOTE = 'Explicit probes only; coverage outside the supplied keys is unknown.';
const AUDITED_COVERAGE_NOTE = 'Probes cover only the keys they name; the audit notes above state what else was checked.';
const AUDIT_ONLY_NOTE = 'Only the audits ran; no probe was read and no step was replayed.';

/** @param {{audits: unknown[], probes: unknown[], steps: unknown[]}} run */
function coverageNote({audits, probes, steps}) {
  if (audits.length === 0) return COVERAGE_NOTE;
  return probes.length + steps.length > 0 ? AUDITED_COVERAGE_NOTE : AUDIT_ONLY_NOTE;
}

/**
 * The entrypoint calls a step makes: one, or several for a multicall.
 * @param {Step} step
 * @returns {Invocation[]}
 */
export const invocationsOf = step => ('calls' in step ? step.calls : [step]);

/** Default number of probes read at once on each side. */
export const DEFAULT_CONCURRENCY = 8;

/**
 * @typedef {{id: string, call: string, args: string[]}} Probe
 * @typedef {{call: string, args: string[]}} Invocation One entrypoint call.
 * @typedef {{id: string, caller: string, call: string, args: string[]}} Call A transaction with one call.
 * @typedef {{id: string, caller: string, calls: Invocation[]}} Multicall
 *   A transaction with several calls that succeed or revert together.
 * @typedef {Call | Multicall} Step
 * @typedef {{id: string, skip: string}} Gap A known coverage gap, reported as NOT_CHECKED.
 *
 * @typedef {object} Adapter
 * @property {(probe: Probe) => Promise<unknown>} read
 *   Returns a normalized application value. Must not change state.
 * @property {(step: Step) => Promise<unknown>} execute
 *   Returns a normalized receipt such as `{status, events}`.
 *   Both methods must throw on infrastructure errors (node down, malformed response),
 *   so those can never be mistaken for an application revert or a match.
 *
 * @typedef {{phase?: string, id: string, reason: string, expected?: {before: unknown, after: unknown}}} AcceptedDiff
 *   A difference the migration is meant to introduce. Without `phase` it applies to every phase.
 *
 * @typedef {{id: string, before: unknown, after: unknown}} Observation A value read on both sides.
 *
 * @typedef {object} Audit
 *   An extra inspection that runs once, right after migration and before any probe or
 *   step, such as the storage audit. Its observations are compared like probe values.
 * @property {string} phase Phase name for its checks; must not collide with a step id.
 * @property {() => Promise<{observations: (Observation | Gap)[], notes?: string[]}>} run
 *
 * @typedef {typeof Status[keyof typeof Status]} CheckStatus
 * @typedef {{phase: string, id: string, status: CheckStatus, before?: unknown, after?: unknown, reason?: string}} Check
 *
 * @typedef {object} Report
 * @property {'PASS' | 'DIFF' | 'NOT_CHECKED'} status
 * @property {Record<CheckStatus, number>} summary Number of checks per status.
 * @property {{phase: string, id: string} | null} firstDivergence First unaccepted difference.
 * @property {AcceptedDiff[]} unusedAcceptedDiffs Acceptances that never matched; likely stale.
 * @property {string[]} notes Facts the audits established, e.g. storage coverage.
 * @property {string} coverage
 * @property {Check[]} checks In replay order.
 */

/**
 * Runs the audits, reads every probe on both deployments after migration, then replays
 * each step on both and reads every probe again.
 *
 * @param {object} options
 * @param {Adapter} options.before The reference (un-migrated) deployment.
 * @param {Adapter} options.after The migrated deployment.
 * @param {(Probe | Gap)[]} options.probes
 * @param {(Step | Gap)[]} [options.steps]
 * @param {AcceptedDiff[]} [options.acceptedDiffs]
 * @param {Audit[]} [options.audits]
 * @param {number} [options.concurrency] Probes read at once on each side.
 * @returns {Promise<Report>}
 */
export async function compareReplay({
  before,
  after,
  probes,
  steps = [],
  acceptedDiffs = [],
  audits = [],
  concurrency = DEFAULT_CONCURRENCY
}) {
  assertAdapter(before, 'before');
  assertAdapter(after, 'after');
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency must be a positive integer, got ${concurrency}`);
  }
  const phases = [INITIAL_PHASE, ...steps.map(step => step.id)];
  for (const {phase} of audits) {
    if (phases.includes(phase)) throw new Error(`Audit phase "${phase}" collides with a replay phase`);
    phases.push(phase);
  }

  const acceptances = new Acceptances(acceptedDiffs);
  /** @type {Check[]} */
  const checks = [];

  /** @returns {Check} */
  const compare = (phase, id, beforeValue, afterValue) => {
    const observed = {phase, id, before: beforeValue, after: afterValue};
    if (isDeepStrictEqual(beforeValue, afterValue)) return {...observed, status: Status.PASS};
    const reason = acceptances.match(phase, observed);
    return reason === undefined
      ? {...observed, status: Status.DIFF}
      : {...observed, status: Status.ACCEPTED, reason};
  };

  /** @param {string} phase */
  const inspect = async phase => {
    const results = await mapConcurrent(probes, concurrency, async probe => {
      if (isGap(probe)) return notChecked(phase, probe.id, probe.skip);
      const [beforeValue, afterValue] = await Promise.all([before.read(probe), after.read(probe)]);
      return compare(phase, probe.id, beforeValue, afterValue);
    });
    checks.push(...results);
  };

  /** @type {string[]} */
  const notes = [];
  for (const audit of audits) {
    const result = await audit.run();
    for (const observation of result.observations) {
      checks.push(isGap(observation)
        ? notChecked(audit.phase, observation.id, observation.skip)
        : compare(audit.phase, observation.id, observation.before, observation.after));
    }
    notes.push(...(result.notes ?? []));
  }

  await inspect(INITIAL_PHASE);
  for (const step of steps) {
    if (isGap(step)) {
      checks.push(notChecked(step.id, RECEIPT_ID, step.skip));
      continue;
    }
    const [beforeReceipt, afterReceipt] = await Promise.all([before.execute(step), after.execute(step)]);
    checks.push(compare(step.id, RECEIPT_ID, beforeReceipt, afterReceipt));
    await inspect(step.id);
  }

  return buildReport(checks, acceptances.unused(), notes, coverageNote({audits, probes, steps}));
}

/** @returns {record is Gap} */
const isGap = record => typeof record.skip === 'string';

/** @returns {Check} */
const notChecked = (phase, id, reason) => ({phase, id, status: Status.NOT_CHECKED, reason});

function assertAdapter(adapter, name) {
  if (typeof adapter?.read !== 'function' || typeof adapter?.execute !== 'function') {
    throw new TypeError(`${name} must be an adapter with read() and execute() methods`);
  }
}

export function matchingAcceptance(entries, phase, {id, before, after}) {
  const scoped = entries.filter(entry => entry.id === id && entry.phase === phase);
  const candidates = scoped.length ? scoped : entries.filter(entry => entry.id === id && entry.phase === undefined);
  const pinned = candidates.filter(entry => Object.hasOwn(entry, 'expected'));
  if (!pinned.length) return candidates[0];
  return pinned.find(({expected}) => isDeepStrictEqual(expected, {before, after}));
}

class Acceptances {
  /** @param {AcceptedDiff[]} entries */
  constructor(entries) {
    this.entries = entries;
    /** @type {Set<AcceptedDiff>} */
    this.used = new Set();
  }

  /**
   * Returns the reason of the matching acceptance, preferring one scoped to `phase`.
   * @returns {string | undefined}
   */
  match(phase, observation) {
    const hit = matchingAcceptance(this.entries, phase, observation);
    if (!hit) return undefined;
    this.used.add(hit);
    return hit.reason;
  }

  unused() {
    return this.entries.filter(entry => !this.used.has(entry));
  }
}

/**
 * @param {Check[]} checks
 * @param {AcceptedDiff[]} unusedAcceptedDiffs
 * @param {string[]} notes
 * @param {string} coverage
 * @returns {Report}
 */
function buildReport(checks, unusedAcceptedDiffs, notes, coverage) {
  const summary = {PASS: 0, DIFF: 0, ACCEPTED: 0, NOT_CHECKED: 0};
  for (const check of checks) summary[check.status] += 1;

  const firstDiff = checks.find(check => check.status === Status.DIFF);
  const observed = summary.PASS + summary.ACCEPTED;
  return {
    status: summary.DIFF > 0 ? Status.DIFF : observed > 0 ? Status.PASS : Status.NOT_CHECKED,
    summary,
    firstDivergence: firstDiff ? {phase: firstDiff.phase, id: firstDiff.id} : null,
    unusedAcceptedDiffs,
    notes,
    coverage,
    checks
  };
}
