import {changesBetween, preview} from './diff.mjs';
import {Status} from './replay.mjs';
import {acceptedGroups, coverageGaps, failures, phaseSummaries, whereOf} from './summary.mjs';

/**
 * A self-contained HTML page for one or more reports: no scripts, no external assets,
 * light and dark themes. Every interpolated value is escaped by the `html` template tag,
 * so text from specs and contracts cannot inject markup.
 */

/**
 * @typedef {import('./replay.mjs').Report} Report
 * @typedef {import('./replay.mjs').Check} Check
 * @typedef {{title: string, report: Report}} Section
 */

/** Markup that is already safe. Only the `html` tag creates it. */
class Markup {
  /** @param {string} value */
  constructor(value) {
    this.value = value;
  }

  toString() {
    return this.value;
  }
}

const ENTITIES = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};
const escape = text => String(text).replace(/[&<>"']/g, character => ENTITIES[character]);

/** @param {unknown} value */
const render = value => {
  if (value instanceof Markup) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return escape(value);
};

/**
 * Template tag: interpolations are escaped unless they are Markup; arrays are joined.
 * @param {TemplateStringsArray} strings
 * @param {...unknown} values
 */
const html = (strings, ...values) => new Markup(strings.reduce((out, string, i) => out + render(values[i - 1]) + string));

const LABELS = {PASS: 'Pass', DIFF: 'Diff', ACCEPTED: 'Accepted', NOT_CHECKED: 'Not checked'};
const CLASSES = {PASS: 'pass', DIFF: 'diff', ACCEPTED: 'accepted', NOT_CHECKED: 'unchecked'};
const ORDER = [Status.PASS, Status.ACCEPTED, Status.NOT_CHECKED, Status.DIFF];

const badge = status => html`<span class="badge ${CLASSES[status]}">${LABELS[status]}</span>`;
const slug = (title, index) => `plan-${index}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;

/** @param {Report} report */
function meter(report) {
  const total = Object.values(report.summary).reduce((sum, count) => sum + count, 0);
  const segments = ORDER.filter(status => report.summary[status] > 0).map(status => {
    const share = ((report.summary[status] / total) * 100).toFixed(2);
    return html`<span class="${CLASSES[status]}" style="width:${share}%" title="${report.summary[status]} ${LABELS[status].toLowerCase()}"></span>`;
  });
  const legend = ORDER.map(status => html`
      <li class="${CLASSES[status]}${report.summary[status] === 0 ? ' zero' : ''}"><b>${report.summary[status]}</b> ${LABELS[status].toLowerCase()}</li>`);
  return html`
    <div class="meter" role="img" aria-label="${total} checks">${segments}</div>
    <ul class="legend">${legend}
    </ul>`;
}

/** @param {Report} report */
function timeline(report) {
  const phases = phaseSummaries(report).map(({phase, status, counts}) => {
    const tally = ORDER.filter(s => counts[s] > 0).map(s => `${counts[s]} ${LABELS[s].toLowerCase()}`).join(' · ');
    return html`
      <li class="${CLASSES[status]}"><span class="dot"></span><span class="phase">${phase}</span><span class="tally">${tally}</span></li>`;
  });
  return phases.length === 0 ? '' : html`
    <ol class="timeline">${phases}
    </ol>`;
}

/** Field-level changes with the old value struck through. */
const changes = (before, after) => changesBetween(before, after).map(change => html`
          <div class="change">${change.path ? html`<span class="path">${change.path}</span>` : ''}<del>${preview(change.before)}</del><span class="arrow">→</span><ins>${preview(change.after)}</ins></div>`);

/** @param {Report} report */
function differences(report) {
  const rows = failures(report).map(check => html`
        <tr><td class="phase">${check.phase}</td><td><code>${check.id}</code></td><td>${changes(check.before, check.after)}
        </td></tr>`);
  return rows.length === 0 ? '' : html`
    <h3>Differences</h3>
    <table class="checks">
      <thead><tr><th>Phase</th><th>Check</th><th>Change</th></tr></thead>
      <tbody>${rows}
      </tbody>
    </table>`;
}

/** @param {Report} report */
function accepted(report) {
  const items = acceptedGroups(report).map(group => html`
      <li><code>${group.id}</code> <span class="where">${whereOf(group)}</span>: ${group.change}<span class="why">${group.reason}</span></li>`);
  return items.length === 0 ? '' : html`
    <h3>Accepted</h3>
    <ul class="groups accepted">${items}
    </ul>`;
}

/** @param {Report} report */
function gaps(report) {
  const items = coverageGaps(report).map(group => html`
      <li><code>${group.id}</code> <span class="where">${whereOf(group)}</span><span class="why">${group.reason}</span></li>`);
  return items.length === 0 ? '' : html`
    <h3>Not checked</h3>
    <ul class="groups unchecked">${items}
    </ul>`;
}

/** @param {Report} report */
function stale(report) {
  const items = report.unusedAcceptedDiffs.map(entry => html`
      <li><code>${entry.phase ?? '*'} › ${entry.id}</code><span class="why">${entry.reason}</span></li>`);
  return items.length === 0 ? '' : html`
    <div class="warning"><strong>Accepted diffs that never matched</strong> (probably stale):
      <ul>${items}
      </ul>
    </div>`;
}

const value = item => (item === undefined ? '' : html`<code>${preview(item)}</code>`);

/** @param {Report} report */
function allChecks(report) {
  if (report.checks.length === 0) return '';
  const rows = report.checks.map(check => html`
          <tr class="${CLASSES[check.status]}"><td>${badge(check.status)}</td><td class="phase">${check.phase}</td><td><code>${check.id}</code></td><td>${value(check.before)}</td><td>${value(check.after)}</td></tr>`);
  return html`
    <details>
      <summary>${report.checks.length === 1 ? 'The only check' : `All ${report.checks.length} checks`}</summary>
      <table class="checks all">
        <thead><tr><th>Status</th><th>Phase</th><th>Check</th><th>Before</th><th>After</th></tr></thead>
        <tbody>${rows}
        </tbody>
      </table>
    </details>`;
}

/**
 * @param {Section} section
 * @param {number} index
 * @param {boolean} standalone The only section: the page heading already names it.
 */
function renderSection({title, report}, index, standalone) {
  const divergence = report.firstDivergence && html`
    <p class="divergence">First divergence: <span class="phase">${report.firstDivergence.phase}</span> › <code>${report.firstDivergence.id}</code></p>`;
  const notes = report.notes.length > 0 && html`
    <ul class="notes">${report.notes.map(note => html`
      <li>${note}</li>`)}
    </ul>`;
  return html`
  <section class="report ${CLASSES[report.status]}" id="${slug(title, index)}">
    ${standalone ? '' : html`<header><h2>${title}</h2>${badge(report.status)}</header>`}${meter(report)}${timeline(report)}${divergence}${notes}${differences(report)}${accepted(report)}${gaps(report)}${stale(report)}${allChecks(report)}
    <p class="coverage">${report.coverage}</p>
  </section>`;
}

/**
 * @param {Section[]} sections
 * @param {{title: string, status: Report['status']}} page
 * @returns {string}
 */
export function renderHtml(sections, {title, status}) {
  const tally = ORDER
    .map(state => ({state, count: sections.filter(section => section.report.status === state).length}))
    .filter(({count}) => count > 0)
    .map(({state, count}) => `${count} ${LABELS[state].toLowerCase()}`)
    .join(' · ');
  const lede = sections.length > 1 && html`
    <p class="lede">${sections.length} plans rehearsed: ${tally}</p>`;
  const nav = sections.length > 1 && html`
  <nav>${sections.map((section, index) => html`
    <a href="#${slug(section.title, index)}" class="${CLASSES[section.report.status]}"><span class="dot"></span>${section.title}</a>`)}
  </nav>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(`${title}: ${status}`)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <header class="page">
    <p class="brand">StateReplay</p>
    <h1>${escape(title)} ${badge(status)}</h1>${render(lede)}
  </header>${render(nav)}${render(sections.map((section, index) => renderSection(section, index, sections.length === 1)))}
  <footer>Generated by StateReplay. PASS means the declared checks agree; see each report's coverage note.</footer>
</main>
</body>
</html>
`;
}

const STYLE = `
:root {
  color-scheme: light dark;
  --bg: #f5f6f8; --card: #ffffff; --text: #151821; --muted: #5f6675; --line: #e2e5ea; --code: #eef0f4;
  --pass: #17784a; --pass-bg: #e2f4ea; --diff: #c4282d; --diff-bg: #fde7e7;
  --accepted: #2554c7; --accepted-bg: #e7edfc; --unchecked: #8c6200; --unchecked-bg: #fbf0d6;
  --brand: linear-gradient(90deg, #ec796b, #b13bce 55%, #3a4be0);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0e1015; --card: #161920; --text: #e6e8ee; --muted: #9ba2b0; --line: #282d38; --code: #20242e;
    --pass: #4fc98e; --pass-bg: #12301f; --diff: #ff6f6f; --diff-bg: #3b1719;
    --accepted: #82a6ff; --accepted-bg: #18244a; --unchecked: #e5b54f; --unchecked-bg: #372c10;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 1120px; margin: 0 auto; padding: 36px 20px 56px; }
code { font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--code); padding: 1px 6px; border-radius: 5px; overflow-wrap: anywhere; }
.page { margin-bottom: 20px; }
.brand { margin: 0 0 4px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; font-size: 12px; background: var(--brand); -webkit-background-clip: text; background-clip: text; color: transparent; }
.lede { margin: 6px 0 0; color: var(--muted); }
h1 { margin: 0; font-size: 28px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
h2 { margin: 0; font-size: 20px; }
h3 { margin: 22px 0 8px; font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
.badge { display: inline-block; font-size: 12px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; padding: 3px 10px; border-radius: 999px; vertical-align: middle; white-space: nowrap; }
.badge.pass { color: var(--pass); background: var(--pass-bg); }
.badge.diff { color: var(--diff); background: var(--diff-bg); }
.badge.accepted { color: var(--accepted); background: var(--accepted-bg); }
.badge.unchecked { color: var(--unchecked); background: var(--unchecked-bg); }
nav { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 20px; }
nav a { display: inline-flex; align-items: center; gap: 8px; padding: 6px 12px; border: 1px solid var(--line); border-radius: 999px; background: var(--card); color: var(--text); text-decoration: none; font-weight: 600; font-size: 14px; }
nav a:hover { border-color: var(--muted); }
.dot { width: 9px; height: 9px; border-radius: 50%; flex: none; background: var(--muted); }
.pass > .dot { background: var(--pass); } .diff > .dot { background: var(--diff); }
.accepted > .dot { background: var(--accepted); } .unchecked > .dot { background: var(--unchecked); }
.report { background: var(--card); border: 1px solid var(--line); border-left: 4px solid var(--muted); border-radius: 12px; padding: 22px 24px; margin: 0 0 20px; box-shadow: 0 1px 2px rgb(0 0 0 / .04); }
.report.pass { border-left-color: var(--pass); } .report.diff { border-left-color: var(--diff); } .report.unchecked { border-left-color: var(--unchecked); }
.report > header { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.meter { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: var(--code); margin: 16px 0 8px; }
.report > .meter:first-child { margin-top: 2px; }
.meter span { display: block; height: 100%; }
.meter .pass { background: var(--pass); } .meter .diff { background: var(--diff); }
.meter .accepted { background: var(--accepted); } .meter .unchecked { background: var(--unchecked); }
.legend { display: flex; flex-wrap: wrap; gap: 4px 18px; list-style: none; margin: 0; padding: 0; color: var(--muted); font-size: 13px; }
.legend b { color: var(--text); }
.legend .zero { opacity: .5; }
.legend .pass b { color: var(--pass); } .legend .diff b { color: var(--diff); }
.legend .accepted b { color: var(--accepted); } .legend .unchecked b { color: var(--unchecked); }
.timeline { display: flex; flex-wrap: wrap; list-style: none; margin: 18px 0 0; padding: 0; gap: 8px 24px; }
.timeline li { position: relative; display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 8px; background: var(--bg); border: 1px solid var(--line); font-size: 13px; }
.timeline li.diff { background: var(--diff-bg); border-color: transparent; }
.timeline .phase { font-weight: 600; }
.timeline .tally { color: var(--muted); }
.timeline li + li::before { content: "→"; position: absolute; left: -18px; color: var(--muted); }
.divergence { margin: 18px 0 0; padding: 10px 14px; border-radius: 8px; background: var(--diff-bg); color: var(--diff); font-weight: 600; }
.divergence code { background: transparent; color: inherit; padding: 0; }
.divergence .phase { font-weight: 700; }
.notes { margin: 16px 0 0; padding-left: 20px; color: var(--muted); }
.notes li { margin: 2px 0; }
table.checks { width: 100%; border-collapse: collapse; font-size: 14px; }
.checks th { text-align: left; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); font-weight: 600; padding: 6px 10px; border-bottom: 1px solid var(--line); }
.checks td { padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
.checks tr:last-child td { border-bottom: 0; }
.checks td.phase { color: var(--muted); white-space: nowrap; }
.change { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; margin: 1px 0; }
.change .path { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; color: var(--muted); }
.change .path::after { content: ":"; }
del, ins { font: 13px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-decoration: none; padding: 1px 6px; border-radius: 5px; overflow-wrap: anywhere; }
del { background: var(--diff-bg); color: var(--diff); }
ins { background: var(--pass-bg); color: var(--pass); }
.arrow { color: var(--muted); }
.groups { list-style: none; margin: 0; padding: 0; }
.groups li { padding: 8px 12px; border-radius: 8px; background: var(--bg); margin: 0 0 6px; }
.groups.accepted li { border-left: 3px solid var(--accepted); }
.groups.unchecked li { border-left: 3px solid var(--unchecked); }
.where { color: var(--muted); font-size: 13px; }
.why { display: block; color: var(--muted); font-size: 13px; margin-top: 2px; }
.warning { margin: 18px 0 0; padding: 10px 14px; border-radius: 8px; background: var(--unchecked-bg); color: var(--unchecked); }
.warning ul { margin: 6px 0 0; padding-left: 18px; }
details { margin: 20px 0 0; }
summary { cursor: pointer; color: var(--muted); font-weight: 600; font-size: 14px; }
.checks.all { margin-top: 10px; }
.checks.all tr.pass td { opacity: .82; }
.coverage { margin: 18px 0 0; color: var(--muted); font-size: 13px; font-style: italic; }
footer { color: var(--muted); font-size: 12px; text-align: center; margin-top: 28px; }
@media (max-width: 640px) { .report { padding: 16px; } .checks td.phase { white-space: normal; } }
`;
