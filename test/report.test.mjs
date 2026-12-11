import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import {colorEnabled, createStyle} from '../src/core/ansi.mjs';
import {formatPlanReports, formatReport, overallStatus} from '../src/core/report.mjs';
import {acceptedGroups, coverageGaps, phaseSummaries} from '../src/core/summary.mjs';

const report = {
  status: 'DIFF',
  summary: {PASS: 1, DIFF: 2, ACCEPTED: 2, NOT_CHECKED: 2},
  firstDivergence: {phase: 'after-migration', id: 'allowance(a|b)'},
  unusedAcceptedDiffs: [{id: 'stale', reason: 'old'}],
  notes: ['Class replaced: V1 → V2.'],
  coverage: 'Explicit probes only.',
  checks: [
    {phase: 'after-migration', id: 'balance', status: 'PASS', before: '1', after: '1'},
    {phase: 'after-migration', id: 'allowance(a|b)', status: 'DIFF', before: '30', after: '0'},
    {phase: 'after-migration', id: 'version', status: 'ACCEPTED', before: '1', after: '2', reason: 'bumped'},
    {phase: 'after-migration', id: 'gap', status: 'NOT_CHECKED', reason: 'unlisted'},
    {phase: 'spend', id: 'receipt', status: 'DIFF', before: {status: 'OK', events: []}, after: {status: 'REVERT', reason: 'ALLOWANCE', events: []}},
    {phase: 'spend', id: 'version', status: 'ACCEPTED', before: '1', after: '2', reason: 'bumped'},
    {phase: 'spend', id: 'gap', status: 'NOT_CHECKED', reason: 'unlisted'}
  ]
};
const clean = {...report, status: 'PASS', firstDivergence: null, unusedAcceptedDiffs: [], notes: [], checks: report.checks.slice(0, 1)};

describe('summary views', () => {
  test('group accepted differences and gaps across phases', () => {
    assert.deepEqual(acceptedGroups(report), [
      {id: 'version', reason: 'bumped', change: '"1" → "2"', phases: ['after-migration', 'spend']}
    ]);
    assert.deepEqual(coverageGaps(report), [{id: 'gap', reason: 'unlisted', phases: ['after-migration', 'spend']}]);
  });

  test('summarize each phase by its most severe status', () => {
    const phases = phaseSummaries({...report, checks: [
      {phase: 'a', id: 'x', status: 'PASS'},
      {phase: 'a', id: 'y', status: 'ACCEPTED'},
      {phase: 'b', id: 'x', status: 'NOT_CHECKED'},
      {phase: 'b', id: 'y', status: 'PASS'},
      {phase: 'c', id: 'x', status: 'DIFF'}
    ]});
    assert.deepEqual(phases.map(({phase, status}) => [phase, status]), [['a', 'ACCEPTED'], ['b', 'NOT_CHECKED'], ['c', 'DIFF']]);
    assert.deepEqual(phases[0].counts, {PASS: 1, DIFF: 0, ACCEPTED: 1, NOT_CHECKED: 0});
  });
});

describe('text', () => {
  test('lists differences field by field and groups what repeats', () => {
    assert.equal(formatReport(report, 'text', {title: 'Demo'}), [
      'Demo: DIFF',
      '  1 pass · 2 diff · 2 accepted · 2 not checked',
      '  Phases: ✗ after-migration · ✗ spend',
      '  First divergence: after-migration › allowance(a|b)',
      '  Class replaced: V1 → V2.',
      '',
      '  DIFF  after-migration  allowance(a|b)  "30" → "0"',
      '  DIFF  spend            receipt         status: "OK" → "REVERT"; reason: (absent) → "ALLOWANCE"',
      '',
      '  Accepted:',
      '    version (2 phases): "1" → "2" — bumped',
      '',
      '  Not checked:',
      '    gap (2 phases): unlisted',
      '',
      '  Warning: accepted diff never matched: * › stale (old)',
      '',
      'Explicit probes only.',
      ''
    ].join('\n'));
  });

  test('a clean single-phase report is two lines and the coverage note', () => {
    assert.equal(formatReport(clean, 'text'), 'StateReplay: PASS\n  1 pass · 2 diff · 2 accepted · 2 not checked\n\nExplicit probes only.\n');
  });

  test('colors statuses without breaking column alignment', () => {
    const colored = formatReport(report, 'text', {color: true});
    assert.match(colored, /^\x1b\[1mStateReplay\x1b\[22m: \x1b\[1m\x1b\[31mDIFF\x1b\[39m\x1b\[22m\n/);
    const plain = colored.replace(/\x1b\[\d+m/g, '');
    assert.equal(plain, formatReport(report, 'text'));
  });
});

describe('markdown', () => {
  test('renders tables, the phase flow and grouped acceptances', () => {
    const markdown = formatReport(report, 'markdown', {title: 'Demo'});
    assert.match(markdown, /^## ❌ Demo: DIFF\n/);
    assert.match(markdown, /\| 1 \| 2 \| 2 \| 2 \|/);
    assert.match(markdown, /\*\*Phases:\*\* ❌ after-migration → ❌ spend/);
    assert.match(markdown, /\n- Class replaced: V1 → V2\.\n/);
    assert.match(markdown, /\| ❌ DIFF \| after-migration \| allowance\(a\\\|b\) \| "30" → "0" \|/);
    assert.match(markdown, /- version \(2 phases\): "1" → "2"\. _bumped_/);
    assert.match(markdown, /<details><summary>⚪ Not checked \(1\)<\/summary>/);
    assert.match(markdown, /> \[!WARNING\]\n> These accepted diffs/);
    assert.match(markdown, /> - \\\* › stale: old/);
  });

  test('cannot be broken out of by spec text', () => {
    const hostile = {...report, checks: [{phase: 'p', id: '<img src=x>|`x`', status: 'DIFF', before: 'a\nb', after: '*'}]};
    const row = formatReport(hostile, 'markdown').split('\n').find(line => line.startsWith('| ❌'));
    assert.equal(row, '| ❌ DIFF | p | \\<img src=x\\>\\|\\`x\\` | "a\\\\nb" → "\\*" |');
  });
});

describe('html', () => {
  test('is a complete, self-contained page', () => {
    const page = formatReport(report, 'html', {title: 'Demo'});
    assert.match(page, /^<!doctype html>\n<html lang="en">/);
    assert.match(page, /<title>Demo: DIFF<\/title>/);
    assert.doesNotMatch(page, /<script|<link|src="http/, 'no scripts or external assets');
    assert.match(page, /<h1>Demo <span class="badge diff">Diff<\/span>/);
    assert.doesNotMatch(page, /<h2>/, 'a single report is not titled twice');
    assert.match(page, /<li class="diff"><span class="dot"><\/span><span class="phase">after-migration<\/span><span class="tally">1 pass · 1 accepted · 1 not checked · 1 diff<\/span><\/li>/);
    assert.match(page, /First divergence: <span class="phase">after-migration<\/span> › <code>allowance\(a\|b\)<\/code>/);
    assert.match(page, /<span class="path">status<\/span><del>&quot;OK&quot;<\/del><span class="arrow">→<\/span><ins>&quot;REVERT&quot;<\/ins>/);
    assert.match(page, /<summary>All 7 checks<\/summary>/);
    assert.match(page, /Accepted diffs that never matched/);
  });

  test('escapes every value from specs and contracts', () => {
    const payload = '<script>alert(1)</script>';
    const hostile = {
      ...report,
      notes: [payload],
      coverage: payload,
      unusedAcceptedDiffs: [{id: payload, reason: payload}],
      checks: [
        {phase: payload, id: payload, status: 'DIFF', before: payload, after: '"\'&'},
        {phase: 'p', id: payload, status: 'ACCEPTED', before: '1', after: '2', reason: payload},
        {phase: 'p', id: payload, status: 'NOT_CHECKED', reason: payload}
      ]
    };
    const page = formatReport(hostile, 'html', {title: payload});
    assert.doesNotMatch(page, /<script>/);
    assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(page, /&quot;\\&quot;&#39;&amp;&quot;/, 'quotes and ampersands are escaped');
  });

  test('puts every plan on one page with a navigation bar', () => {
    const page = formatPlanReports({atomic: clean, broken: report}, 'html');
    assert.equal(page.match(/<section class="report /g).length, 2);
    assert.match(page, /<title>Migration rehearsal: DIFF<\/title>/);
    assert.match(page, /<p class="lede">2 plans rehearsed: 1 pass · 1 diff<\/p>/);
    assert.match(page, /<a href="#plan-0-plan-atomic" class="pass"><span class="dot"><\/span>Plan &quot;atomic&quot;<\/a>/);
    assert.match(page, /<section class="report diff" id="plan-1-plan-broken">/);
  });
});

test('json round-trips the report', () => {
  assert.deepEqual(JSON.parse(formatReport(report, 'json')), report);
});

test('unknown formats are rejected', () => {
  assert.throws(() => formatReport(report, 'xml'), /Unknown format "xml"/);
});

test('overallStatus fails on any difference and passes only when every report passes', () => {
  const pass = {...report, status: 'PASS'};
  const unchecked = {...report, status: 'NOT_CHECKED'};
  assert.equal(overallStatus([pass, report, unchecked]), 'DIFF');
  assert.equal(overallStatus([pass, pass]), 'PASS');
  assert.equal(overallStatus([pass, unchecked]), 'NOT_CHECKED');
  assert.equal(overallStatus([]), 'NOT_CHECKED', 'no plan run is not a pass');
});

test('plan reports render one section per plan, and JSON nests them under plans', () => {
  const reports = {complete: clean, broken: report};
  const text = formatPlanReports(reports, 'text');
  assert.match(text, /^Plan "complete": PASS\n/);
  assert.match(text, /\n\nPlan "broken": DIFF\n/);
  assert.match(formatPlanReports(reports, 'markdown', {title: name => `Runbook ${name}`}), /^## ✅ Runbook complete: PASS/);
  assert.deepEqual(JSON.parse(formatPlanReports(reports, 'json')), {status: 'DIFF', plans: reports});
});

describe('ansi', () => {
  test('styles are identities when colors are off', () => {
    assert.equal(createStyle(false).red('x'), 'x');
    assert.equal(createStyle(true).red('x'), '\x1b[31mx\x1b[39m');
  });

  test('colors only a terminal, honouring NO_COLOR and FORCE_COLOR', () => {
    assert.equal(colorEnabled({isTTY: true}, {}), true);
    assert.equal(colorEnabled({isTTY: false}, {}), false);
    assert.equal(colorEnabled({isTTY: true}, {TERM: 'dumb'}), false);
    assert.equal(colorEnabled({isTTY: true}, {NO_COLOR: '1'}), false);
    assert.equal(colorEnabled({isTTY: false}, {FORCE_COLOR: '1'}), true);
    assert.equal(colorEnabled({isTTY: true}, {FORCE_COLOR: '0'}), false);
  });
});
