import assert from 'node:assert/strict';
import {chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {DevnetPool, rpc} from '../src/starknet/devnet.mjs';

const FAKE = fileURLToPath(new URL('./helpers/fake-devnet.mjs', import.meta.url));

/** Wraps the fake node script in an executable, as DEVNET_BIN expects a binary. */
async function fakeBinary(t, mode = '') {
  const dir = await mkdtemp(join(tmpdir(), 'fake-devnet-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const bin = join(dir, 'starknet-devnet');
  await writeFile(bin, `#!/bin/sh\nFAKE_DEVNET_MODE=${mode} exec "${process.execPath}" "${FAKE}" "$@"\n`);
  await chmod(bin, 0o755);
  return bin;
}

test('start returns the predeployed accounts in order, and stop ends that node only', async t => {
  const pool = new DevnetPool(await fakeBinary(t));
  t.after(() => pool.close());
  const [first, second] = await Promise.all([pool.start({accounts: 4}), pool.start()]);
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/rpc$/);
  assert.notEqual(first.url, second.url);
  assert.deepEqual(first.accounts.map(account => BigInt(account.address)), [1n, 2n, 3n, 4n]);
  assert.equal(second.accounts.length, 3, 'three accounts by default');
  await assert.rejects(first.call('starknet_nope'), /starknet_nope: .*Method not found/);

  await first.stop();
  await assert.rejects(rpc(first.url, 'devnet_getPredeployedAccounts'));
  assert.equal((await second.call('devnet_getPredeployedAccounts')).length, 3);
});

test('fromSnapshot loads the dump into a fresh node', async t => {
  const pool = new DevnetPool(await fakeBinary(t));
  t.after(() => pool.close());
  const dump = [{method: 'starknet_addDeclareTransaction', params: {}}];
  const node = await pool.fromSnapshot(dump);
  assert.deepEqual(await node.call('devnet_dump'), dump);
});

test('close stops every node', async t => {
  const pool = new DevnetPool(await fakeBinary(t));
  const nodes = await Promise.all([pool.start(), pool.start()]);
  await pool.close();
  for (const node of nodes) await assert.rejects(rpc(node.url, 'devnet_dump'));
});

test('a node that exits during startup fails fast with its stderr', async t => {
  const pool = new DevnetPool(await fakeBinary(t, 'crash'));
  t.after(() => pool.close());
  await assert.rejects(pool.start(), /^Error: Local Devnet failed to start: exited with code 3\. fake devnet: boom$/);
});

test('a missing binary is reported', async t => {
  const pool = new DevnetPool('/nonexistent/starknet-devnet');
  t.after(() => pool.close());
  await assert.rejects(pool.start(), /Local Devnet failed to start: spawn \/nonexistent\/starknet-devnet ENOENT/);
});
