import {describeChange} from './diff.mjs';
import {Status} from './replay.mjs';

/**
 * Views of a report shared by every human-readable format: what failed, what was
 * accepted, what could not be checked, and how each phase went.
 */

/**
 * @typedef {import('./replay.mjs').Report} Report
 * @typedef {import('./replay.mjs').Check} Check
 * @typedef {import('./replay.mjs').CheckStatus} CheckStatus
 * @typedef {{id: string, reason: string, change: string, phases: string[]}} AcceptedGroup
 * @typedef {{id: string, reason: string, phases: string[]}} GapGroup
 * @typedef {{phase: string, status: CheckStatus, counts: Record<CheckStatus, number>}} PhaseSummary
 */

/** Statuses from most to least severe; a phase shows its most severe one. */
export const SEVERITY = Object.freeze([Status.DIFF, Status.NOT_CHECKED, Status.ACCEPTED, Status.PASS]);

/**
 * Unaccepted differences, in replay order.
 * @param {Report} report
 */
export const failures = report => report.checks.filter(check => check.status === Status.DIFF);

/**
 * Groups records by `key`, keeping first-seen order and collecting their phases.
 * @template {{phases: string[]}} G
 * @param {Check[]} checks
 * @param {(check: Check) => string} key
 * @param {(check: Check) => Omit<G, 'phases'>} create
 * @returns {G[]}
 */
function groupByKey(checks, key, create) {
  /** @type {Map<string, G>} */
  const groups = new Map();
  for (const check of checks) {
    const id = key(check);
    if (!groups.has(id)) groups.set(id, /** @type {G} */ (/** @type {unknown} */ ({...create(check), phases: []})));
    /** @type {G} */ (groups.get(id)).phases.push(check.phase);
  }
  return [...groups.values()];
}

/**
 * Accepted differences grouped by check, reason and change, since an accepted
 * difference usually repeats in every phase.
 * @param {Report} report
 * @returns {AcceptedGroup[]}
 */
export function acceptedGroups(report) {
  const accepted = report.checks.filter(check => check.status === Status.ACCEPTED);
  return groupByKey(accepted, check => JSON.stringify([check.id, check.reason, describeChange(check.before, check.after)]),
    check => ({id: check.id, reason: String(check.reason), change: describeChange(check.before, check.after)}));
}

/**
 * NOT_CHECKED records grouped by id and reason, since a skipped probe repeats in every phase.
 * @param {Report} report
 * @returns {GapGroup[]}
 */
export function coverageGaps(report) {
  const gaps = report.checks.filter(check => check.status === Status.NOT_CHECKED);
  return groupByKey(gaps, check => JSON.stringify([check.id, check.reason]),
    check => ({id: check.id, reason: String(check.reason)}));
}

/**
 * Every phase in replay order, with its check counts and most severe status.
 * @param {Report} report
 * @returns {PhaseSummary[]}
 */
export function phaseSummaries(report) {
  /** @type {Map<string, Record<CheckStatus, number>>} */
  const phases = new Map();
  for (const {phase, status} of report.checks) {
    if (!phases.has(phase)) phases.set(phase, {PASS: 0, DIFF: 0, ACCEPTED: 0, NOT_CHECKED: 0});
    /** @type {Record<CheckStatus, number>} */ (phases.get(phase))[status] += 1;
  }
  return [...phases].map(([phase, counts]) => ({
    phase,
    counts,
    status: /** @type {CheckStatus} */ (SEVERITY.find(status => counts[status] > 0))
  }));
}

/**
 * Where a grouped record occurred: its single phase, or how many phases.
 * @param {{phases: string[]}} group
 */
export const whereOf = ({phases}) => (phases.length === 1 ? phases[0] : `${phases.length} phases`);

/**
 * `18 pass · 0 diff · 3 accepted · 0 not checked`
 * @param {Report} report
 */
export const countsLine = ({summary}) =>
  `${summary.PASS} pass · ${summary.DIFF} diff · ${summary.ACCEPTED} accepted · ${summary.NOT_CHECKED} not checked`;
