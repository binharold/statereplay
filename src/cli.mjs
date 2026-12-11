import {writeFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {colorEnabled, createStyle} from './core/ansi.mjs';
import {formatPlanReports, formatReport, FORMATS, overallStatus} from './core/report.mjs';
import {Status, compareReplay} from './core/replay.mjs';
import {loadFixture} from './demo/fixture.mjs';
import {createTokenModel, migrateState} from './demo/token-model.mjs';

export const DEFAULT_FIXTURE = new URL('../examples/demo.json', import.meta.url);

/** 0: every observed check agrees · 1: a difference, or nothing observed · 2: bad input or run error. */
export const ExitCode = Object.freeze({SUCCESS: 0, FAILURE: 1, ERROR: 2});

const USAGE = `Usage:
  statereplay [demo] [options]          Replay a fixture against the in-memory token
  statereplay devnet <spec> [options]   Rehearse a migration runbook on local Starknet Devnet nodes

Options:
      --format <format>  Report format: ${FORMATS.join(', ')} (default: text)
      --json             Shorthand for --format json
      --strict           Fail on unchecked records or unused accepted differences
  -o, --output <path>    Write the report to a file instead of stdout
  -h, --help             Show this help

demo:
  -f, --fixture <path>   Fixture to replay (default: examples/demo.json)
      --broken           Simulate a migration that drops every allowance

devnet:
  -p, --plan <name>      Rehearse only this plan; repeat for several (default: all)
      --devnet <path>    starknet-devnet binary (default: $DEVNET_BIN, then PATH)
  -q, --quiet            Do not print progress to stderr

Text output is colored on a terminal; set NO_COLOR=1 to turn that off.

Exit codes:
  0  every observed check agrees
  1  a difference, a failed plan, no observations, or a strict check failure
  2  invalid input or a run error
`;

const COMMON_OPTIONS = {
  format: {type: 'string'},
  json: {type: 'boolean', default: false},
  strict: {type: 'boolean', default: false},
  output: {type: 'string', short: 'o'},
  help: {type: 'boolean', short: 'h', default: false}
};

const COMMANDS = {
  demo: {
    fixture: {type: 'string', short: 'f'},
    broken: {type: 'boolean', default: false}
  },
  devnet: {
    plan: {type: 'string', short: 'p', multiple: true},
    devnet: {type: 'string'},
    quiet: {type: 'boolean', short: 'q', default: false}
  }
};

/**
 * @typedef {{write(text: string): unknown, isTTY?: boolean}} Writable
 * @typedef {{stdout: Writable, stderr: Writable, env?: Record<string, string | undefined>}} IO
 */

/**
 * Runs the CLI and returns its exit code. Output goes through `io` so tests can capture it.
 * @param {string[]} argv
 * @param {IO} [io]
 * @returns {Promise<number>}
 */
export async function main(argv, io = process) {
  try {
    const {command, values, positionals} = parseCommandLine(argv);
    if (values.help) {
      io.stdout.write(USAGE);
      return ExitCode.SUCCESS;
    }
    const format = parseFormat(values);
    const env = io.env ?? {};
    const color = format === 'text' && values.output === undefined && colorEnabled(io.stdout, env);
    const {status, output, reports} = command === 'devnet'
      ? await runDevnet(positionals, values, {format, color}, io)
      : await runDemo(positionals, values, {format, color});

    if (values.output === undefined) {
      io.stdout.write(output);
    } else {
      await writeFile(String(values.output), output);
      io.stdout.write(`${status}: report written to ${values.output}\n`);
    }
    let failed = status !== Status.PASS;
    if (values.strict) {
      for (const [name, report] of Object.entries(reports)) {
        const unchecked = report.summary.NOT_CHECKED;
        const unused = report.unusedAcceptedDiffs.length;
        if (unchecked || unused) {
          io.stderr.write(`statereplay: --strict failed for ${name}: ${unchecked} unchecked, ${unused} unused accepted differences\n`);
          failed = true;
        }
      }
    }
    return failed ? ExitCode.FAILURE : ExitCode.SUCCESS;
  } catch (error) {
    io.stderr.write(`statereplay: ${/** @type {Error} */ (error).message}\n`);
    return ExitCode.ERROR;
  }
}

/**
 * The first argument picks the command when it is one; otherwise the demo runs.
 * @param {string[]} argv
 */
function parseCommandLine(argv) {
  const named = Object.hasOwn(COMMANDS, argv[0]);
  const command = named ? /** @type {keyof typeof COMMANDS} */ (argv[0]) : 'demo';
  const {values, positionals} = parseArgs({
    args: named ? argv.slice(1) : argv,
    options: /** @type {import('node:util').ParseArgsOptionsConfig} */ ({...COMMON_OPTIONS, ...COMMANDS[command]}),
    strict: true,
    allowPositionals: true
  });
  return {command, values: /** @type {Record<string, any>} */ (values), positionals};
}

/** @returns {import('./core/report.mjs').Format} */
function parseFormat(values) {
  if (values.json && values.format !== undefined && values.format !== 'json') {
    throw new Error(`--json conflicts with --format ${values.format}`);
  }
  const format = values.json ? 'json' : values.format ?? 'text';
  if (!FORMATS.includes(format)) throw new Error(`Unknown format "${format}" (expected ${FORMATS.join(', ')})`);
  return format;
}

/**
 * @typedef {{format: import('./core/report.mjs').Format, color: boolean}} Output
 */

/**
 * Replays a fixture against the in-memory token before and after a simulated migration.
 * @param {string[]} positionals
 * @param {Record<string, any>} values
 * @param {Output} output
 */
async function runDemo(positionals, values, {format, color}) {
  if (positionals.length > 0) throw new Error(`unexpected argument "${positionals[0]}" (see --help)`);
  const fixture = await loadFixture(values.fixture ?? DEFAULT_FIXTURE);
  const report = await compareReplay({
    ...fixture,
    before: createTokenModel(fixture),
    after: createTokenModel(migrateState(fixture, {dropAllowances: values.broken}))
  });
  const title = `StateReplay in-memory demo${values.broken ? ' (broken migration)' : ''}`;
  return {status: report.status, output: formatReport(report, format, {title, color}), reports: {demo: report}};
}

/**
 * Rehearses a spec's plans on Devnet. Loaded lazily so the demo never needs starknet.js.
 * @param {string[]} positionals
 * @param {Record<string, any>} values
 * @param {Output} output
 * @param {IO} io
 */
async function runDevnet(positionals, values, {format, color}, io) {
  if (positionals.length !== 1) throw new Error('devnet needs exactly one rehearsal spec path (see --help)');
  const [{loadSpec}, {rehearse}, {DevnetPool}] = await Promise.all([
    import('./starknet/spec.mjs'),
    import('./starknet/rehearsal.mjs'),
    import('./starknet/devnet.mjs')
  ]);
  const spec = await loadSpec(positionals[0]);
  const pool = new DevnetPool(values.devnet);
  try {
    const reports = await rehearse(spec, {plans: values.plan, pool, onProgress: values.quiet ? undefined : progress(io)});
    return {status: overallStatus(Object.values(reports)), output: formatPlanReports(reports, format, {color}), reports};
  } finally {
    await pool.close();
  }
}

/**
 * Progress lines on stderr, stamped with the seconds since the run started.
 * @param {IO} io
 */
function progress(io) {
  const started = performance.now();
  const style = createStyle(colorEnabled(io.stderr, io.env ?? {}));
  return message => {
    const seconds = ((performance.now() - started) / 1000).toFixed(1).padStart(5);
    io.stderr.write(`${style.dim(`[${seconds}s]`)} ${message}\n`);
  };
}
