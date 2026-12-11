import {createStyle} from './ansi.mjs';
import {describeChange} from './diff.mjs';
import {renderHtml} from './html.mjs';
import {Status} from './replay.mjs';
import {acceptedGroups, countsLine, coverageGaps, failures, phaseSummaries, whereOf} from './summary.mjs';

/**
 * @typedef {import('./replay.mjs').Report} Report
 * @typedef {import('./replay.mjs').CheckStatus} CheckStatus
 * @typedef {import('./ansi.mjs').Style} Style
 * @typedef {'text' | 'json' | 'markdown' | 'html'} Format
 * @typedef {{title?: string, color?: boolean}} FormatOptions
 */

/** @type {readonly Format[]} */
export const FORMATS = Object.freeze(['text', 'json', 'markdown', 'html']);

/**
 * Renders a report from `compareReplay`. `color` adds ANSI colors to the text format.
 * @param {Report} report
 * @param {Format} format
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatReport(report, format, {title = 'StateReplay', color = false} = {}) {
  switch (format) {
    case 'json': return `${JSON.stringify(report, null, 2)}\n`;
    case 'text': return formatText(report, title, createStyle(color));
    case 'markdown': return formatMarkdown(report, title);
    case 'html': return renderHtml([{title, report}], {title, status: report.status});
    default: throw new Error(`Unknown format "${format}" (expected ${FORMATS.join(', ')})`);
  }
}

/**
 * The status of several reports together: DIFF if any differs, PASS if all pass.
 * @param {Report[]} reports
 * @returns {Report['status']}
 */
export function overallStatus(reports) {
  if (reports.some(report => report.status === Status.DIFF)) return Status.DIFF;
  return reports.length > 0 && reports.every(report => report.status === Status.PASS) ? Status.PASS : Status.NOT_CHECKED;
}

/**
 * Renders named reports, e.g. one per migration plan. JSON nests them under `plans`;
 * HTML puts them on one page.
 * @param {Record<string, Report>} reports
 * @param {Format} format
 * @param {{title?: (name: string) => string, color?: boolean, pageTitle?: string}} [options]
 * @returns {string}
 */
export function formatPlanReports(reports, format, {title = name => `Plan "${name}"`, color, pageTitle = 'Migration rehearsal'} = {}) {
  const status = overallStatus(Object.values(reports));
  if (format === 'json') return `${JSON.stringify({status, plans: reports}, null, 2)}\n`;
  if (format === 'html') {
    const sections = Object.entries(reports).map(([name, report]) => ({title: title(name), report}));
    return renderHtml(sections, {title: pageTitle, status});
  }
  return Object.entries(reports)
    .map(([name, report]) => formatReport(report, format, {title: title(name), color}))
    .join('\n');
}

const SYMBOLS = {PASS: '✓', DIFF: '✗', ACCEPTED: '≈', NOT_CHECKED: '○'};

/** @param {Style} style */
const statusStyles = style => ({PASS: style.green, DIFF: style.red, ACCEPTED: style.cyan, NOT_CHECKED: style.yellow});

/**
 * @param {Report} report
 * @param {string} title
 * @param {Style} style
 */
function formatText(report, title, style) {
  const paint = statusStyles(style);
  const lines = [`${style.bold(title)}: ${style.bold(paint[report.status](report.status))}`, `  ${countsLine(report)}`];

  const phases = phaseSummaries(report);
  if (phases.length > 1) {
    lines.push(`  ${style.dim('Phases:')} ${phases.map(({phase, status}) => paint[status](`${SYMBOLS[status]} ${phase}`)).join(style.dim(' · '))}`);
  }
  if (report.firstDivergence) {
    lines.push(`  ${style.red('First divergence:')} ${report.firstDivergence.phase} › ${report.firstDivergence.id}`);
  }
  for (const note of report.notes) lines.push(`  ${note}`);

  const rows = failures(report);
  if (rows.length > 0) {
    const width = field => Math.max(...rows.map(row => row[field].length));
    const [phaseWidth, idWidth] = [width('phase'), width('id')];
    lines.push('');
    for (const row of rows) {
      const change = describeChange(row.before, row.after);
      lines.push(`  ${paint.DIFF('DIFF')}  ${row.phase.padEnd(phaseWidth)}  ${style.bold(row.id.padEnd(idWidth))}  ${change}`);
    }
  }

  const accepted = acceptedGroups(report);
  if (accepted.length > 0) {
    lines.push('', `  ${paint.ACCEPTED('Accepted:')}`);
    for (const group of accepted) {
      lines.push(`    ${group.id} (${whereOf(group)}): ${group.change} ${style.dim(`— ${group.reason}`)}`);
    }
  }

  const gaps = coverageGaps(report);
  if (gaps.length > 0) {
    lines.push('', `  ${paint.NOT_CHECKED('Not checked:')}`);
    for (const gap of gaps) lines.push(`    ${gap.id} (${whereOf(gap)}): ${gap.reason}`);
  }

  for (const entry of report.unusedAcceptedDiffs) {
    lines.push('', `  ${style.yellow('Warning:')} accepted diff never matched: ${entry.phase ?? '*'} › ${entry.id} (${entry.reason})`);
  }
  lines.push('', style.dim(report.coverage));
  return `${lines.join('\n')}\n`;
}

const ICONS = {PASS: '✅', DIFF: '❌', ACCEPTED: '☑️', NOT_CHECKED: '⚪'};

/** Escapes text for inline GitHub-flavoured Markdown, including table cells. */
const md = text => String(text)
  .replace(/[\\`*_[\]|<>]/g, character => `\\${character}`)
  .replace(/\r?\n/g, ' ');

/**
 * @param {Report} report
 * @param {string} title
 */
function formatMarkdown(report, title) {
  const {summary} = report;
  const lines = [
    `## ${ICONS[report.status]} ${md(title)}: ${report.status}`,
    '',
    '| Pass | Diff | Accepted | Not checked |',
    '| ---: | ---: | ---: | ---: |',
    `| ${summary.PASS} | ${summary.DIFF} | ${summary.ACCEPTED} | ${summary.NOT_CHECKED} |`
  ];
  const phases = phaseSummaries(report);
  if (phases.length > 1) {
    lines.push('', `**Phases:** ${phases.map(({phase, status}) => `${ICONS[status]} ${md(phase)}`).join(' → ')}`);
  }
  if (report.firstDivergence) {
    lines.push('', `**First divergence:** ${md(report.firstDivergence.phase)} › ${md(report.firstDivergence.id)}`);
  }
  if (report.notes.length > 0) {
    lines.push('', ...report.notes.map(note => `- ${md(note)}`));
  }

  const rows = failures(report);
  if (rows.length > 0) {
    lines.push('', '| Status | Phase | Check | Change |', '| --- | --- | --- | --- |');
    for (const row of rows) {
      lines.push(`| ${ICONS.DIFF} DIFF | ${md(row.phase)} | ${md(row.id)} | ${md(describeChange(row.before, row.after))} |`);
    }
  }

  const accepted = acceptedGroups(report);
  if (accepted.length > 0) {
    lines.push('', `**${ICONS.ACCEPTED} Accepted**`, '');
    for (const group of accepted) {
      lines.push(`- ${md(group.id)} (${md(whereOf(group))}): ${md(group.change)}. _${md(group.reason)}_`);
    }
  }

  const gaps = coverageGaps(report);
  if (gaps.length > 0) {
    lines.push('', `<details><summary>${ICONS.NOT_CHECKED} Not checked (${gaps.length})</summary>`, '');
    for (const gap of gaps) lines.push(`- ${md(gap.id)} (${md(whereOf(gap))}): ${md(gap.reason)}`);
    lines.push('', '</details>');
  }

  if (report.unusedAcceptedDiffs.length > 0) {
    lines.push('', '> [!WARNING]', '> These accepted diffs never matched a difference and may be stale:');
    for (const entry of report.unusedAcceptedDiffs) {
      lines.push(`> - ${md(entry.phase ?? '*')} › ${md(entry.id)}: ${md(entry.reason)}`);
    }
  }
  lines.push('', `_${md(report.coverage)}_`);
  return `${lines.join('\n')}\n`;
}
