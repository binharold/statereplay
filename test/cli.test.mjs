import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, test} from 'node:test';
import {ExitCode, main} from '../src/cli.mjs';

async function cli(...argv) {
  const out = {stdout: '', stderr: ''};
  const io = {stdout: {write: s => { out.stdout += s; }}, stderr: {write: s => { out.stderr += s; }}};
  const code = await main(argv, io);
  return {code, ...out};
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'statereplay-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

test('the bundled demo passes, and the broken migration fails', async () => {
  assert.equal((await cli()).code, ExitCode.SUCCESS);
  const broken = await cli('--broken', '--json');
  assert.equal(broken.code, ExitCode.FAILURE);
  const spend = JSON.parse(broken.stdout).checks.find(c => c.phase === 'spend' && c.id === 'receipt');
  assert.deepEqual([spend.before.status, spend.after.status], ['OK', 'REVERT']);
});

test('unlisted keys stay unchecked and malformed input exits 2', async t => {
  const dir = await tempDir(t);
  const file = join(dir, 'input.json');
  const data = {balances: {alice: '17'}, probes: [{id: 'missing', call: 'balance_of', args: ['@bob']}]};
  await writeFile(file, JSON.stringify(data));
  const result = await cli('--fixture', file, '--json');
  assert.equal(result.code, ExitCode.FAILURE);
  assert.equal(JSON.parse(result.stdout).status, 'NOT_CHECKED');

  data.balances.alice = -1;
  await writeFile(file, JSON.stringify(data));
  const invalid = await cli('-f', file);
  assert.equal(invalid.code, ExitCode.ERROR);
  assert.match(invalid.stderr, /Invalid fixture at balances\.alice/);
  assert.equal((await cli('-f', join(dir, 'absent.json'))).code, ExitCode.ERROR);
});

test('--strict fails on partial coverage and stale rules while keeping JSON parseable', async t => {
  const demo = await cli('demo', '--strict', '--json');
  assert.equal(demo.code, ExitCode.FAILURE);
  assert.equal(JSON.parse(demo.stdout).summary.NOT_CHECKED, 5);
  assert.match(demo.stderr, /5 unchecked/);
  const file = join(await tempDir(t), 'input.json');
  const data = {balances: {alice: '17'}, probes: [{id: 'supply', call: 'total_supply', args: []}]};
  await writeFile(file, JSON.stringify(data));
  assert.equal((await cli('-f', file, '--strict')).code, ExitCode.SUCCESS);
  await writeFile(file, JSON.stringify({...data, acceptedDiffs: [{id: 'supply', reason: 'rebased'}]}));
  assert.equal((await cli('-f', file)).code, ExitCode.SUCCESS);
  const stale = await cli('-f', file, '--strict');
  assert.equal(stale.code, ExitCode.FAILURE);
  assert.match(stale.stderr, /1 unused/);
});

test('the CLI accepts only the specified transition', async t => {
  const file = join(await tempDir(t), 'input.json');
  const data = {
    balances: {alice: '100', bob: '0'},
    allowances: [{owner: 'alice', spender: 'bob', amount: '30'}],
    probes: [{id: 'limit', call: 'allowance', args: ['@alice', '@bob']}],
    acceptedDiffs: [{id: 'limit', reason: 'reset', expected: {before: '30', after: '0'}}]
  };
  const run = async () => {
    await writeFile(file, JSON.stringify(data));
    return cli('-f', file, '--broken', '--strict', '--json');
  };
  const matched = await run();
  assert.equal(matched.code, ExitCode.SUCCESS);
  assert.equal(JSON.parse(matched.stdout).summary.ACCEPTED, 1);
  data.allowances[0].amount = '31';
  const drift = await run();
  assert.equal(drift.code, ExitCode.FAILURE);
  assert.equal(JSON.parse(drift.stdout).summary.DIFF, 1);
  delete data.acceptedDiffs[0].expected.after;
  assert.equal((await run()).code, ExitCode.ERROR);
});

test('--output writes the report and prints a one-line status', async t => {
  const file = join(await tempDir(t), 'report.md');
  const result = await cli('--broken', '--format', 'markdown', '-o', file);
  assert.equal(result.code, ExitCode.FAILURE);
  assert.equal(result.stdout, `DIFF: report written to ${file}\n`);
  assert.match(await readFile(file, 'utf8'), /^## ❌ StateReplay in-memory demo \(broken migration\): DIFF/);
});

test('bad options exit 2 and --help exits 0', async () => {
  assert.equal((await cli('--nope')).code, ExitCode.ERROR);
  assert.equal((await cli('--format', 'xml')).code, ExitCode.ERROR);
  assert.match((await cli('--json', '--format', 'text')).stderr, /conflicts/);
  assert.match((await cli('demo', 'extra')).stderr, /unexpected argument "extra"/);
  assert.equal((await cli('demo', '--plan', 'x')).code, ExitCode.ERROR, 'devnet options are not demo options');
  const help = await cli('--help');
  assert.equal(help.code, ExitCode.SUCCESS);
  assert.match(help.stdout, /^Usage:\n  statereplay \[demo\]/);
  assert.equal((await cli('devnet', '-h')).stdout, help.stdout);
});

test('colors text on a terminal unless NO_COLOR is set, and never colors files', async t => {
  const run = async (env, ...argv) => {
    let stdout = '';
    const io = {stdout: {isTTY: true, write: s => { stdout += s; }}, stderr: {write: () => {}}, env};
    await main(argv, io);
    return stdout;
  };
  assert.match(await run({}, '--broken'), /\x1b\[31m/);
  assert.doesNotMatch(await run({NO_COLOR: '1'}, '--broken'), /\x1b\[/);
  assert.doesNotMatch(await run({}, '--broken', '--format', 'markdown'), /\x1b\[/);
  const file = join(await tempDir(t), 'report.txt');
  await run({}, '--broken', '-o', file);
  assert.doesNotMatch(await readFile(file, 'utf8'), /\x1b\[/);
});

test('--format html writes a standalone page', async t => {
  const file = join(await tempDir(t), 'report.html');
  assert.equal((await cli('--broken', '--format', 'html', '-o', file)).code, ExitCode.FAILURE);
  const page = await readFile(file, 'utf8');
  assert.match(page, /^<!doctype html>/);
  assert.match(page, /<title>StateReplay in-memory demo \(broken migration\): DIFF<\/title>/);
});

test('demo is the default command', async () => {
  assert.deepEqual(await cli('demo', '--broken', '--json'), await cli('--broken', '--json'));
});

describe('devnet', () => {
  const EXAMPLE = fileURLToPath(new URL('../examples/token-upgrade.rehearsal.json', import.meta.url));

  test('needs exactly one spec', async () => {
    assert.match((await cli('devnet')).stderr, /exactly one rehearsal spec/);
    assert.equal((await cli('devnet', EXAMPLE, EXAMPLE)).code, ExitCode.ERROR);
  });

  test('rejects invalid specs and unknown plans before starting a node', async t => {
    const dir = await tempDir(t);
    const spec = join(dir, 'spec.json');
    await writeFile(spec, JSON.stringify({accounts: []}));
    const invalid = await cli('devnet', spec, '--devnet', '/nonexistent/devnet');
    assert.equal(invalid.code, ExitCode.ERROR);
    assert.match(invalid.stderr, /^statereplay: Invalid rehearsal spec at accounts:/);

    const unknown = await cli('devnet', EXAMPLE, '-p', 'atomic', '-p', 'nope', '--devnet', '/nonexistent/devnet');
    assert.match(unknown.stderr, /unknown plan "nope" \(expected one of atomic, sequential, forgets-allowances, wrong-admin\)/);
  });

  test('explains how to build missing artifacts', async t => {
    const dir = await tempDir(t);
    const spec = JSON.parse(await readFile(EXAMPLE, 'utf8'));
    spec.contracts = {TokenV1: './missing/pkg_TokenV1', TokenV2: './missing/pkg_TokenV2'};
    await writeFile(join(dir, 'spec.json'), JSON.stringify(spec));
    const result = await cli('devnet', join(dir, 'spec.json'), '-q', '--devnet', '/nonexistent/devnet');
    assert.equal(result.code, ExitCode.ERROR);
    assert.match(result.stderr, /artifacts for TokenV1 not found at .*missing\/pkg_TokenV1\.contract_class\.json; build the contracts first \(scarb build\)/);
  });
});

test('the executable sets the process exit code', () => {
  const bin = fileURLToPath(new URL('../bin/statereplay.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [bin, '--broken'], {encoding: 'utf8'});
  assert.equal(result.status, ExitCode.FAILURE);
  assert.match(result.stdout, /First divergence: after-migration › allowance\(alice,bob\)/);
});
