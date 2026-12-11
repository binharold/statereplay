import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {Account, RpcProvider} from 'starknet';

const HOST = '127.0.0.1';
const STARTUP_ATTEMPTS = 240;
const STARTUP_POLL_MS = 50;
const RPC_TIMEOUT_MS = 10_000;
const STDERR_TAIL = 1500;

/** Fixed flags so every node derives the same predeployed accounts and block timestamps. */
const DETERMINISTIC_FLAGS = ['--seed', '42', '--start-time', '1700000000'];

/**
 * @typedef {object} DevnetNode
 * @property {string} url JSON-RPC endpoint.
 * @property {RpcProvider} provider
 * @property {Account[]} accounts Predeployed accounts, always in the same order.
 * @property {(method: string, params?: object) => Promise<any>} call Raw JSON-RPC call.
 * @property {() => Promise<void>} stop Stops this node early; `close()` stops the rest.
 */

/** @returns {Promise<number>} */
async function freePort() {
  const server = createServer().listen(0, HOST);
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  const {port} = /** @type {import('node:net').AddressInfo} */ (server.address());
  await new Promise(resolve => server.close(resolve));
  return port;
}

/**
 * @param {string} url
 * @param {string} method
 * @param {object} [params]
 */
export async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(`${method}: ${JSON.stringify(payload.error)}`);
  return payload.result;
}

/**
 * Starts loopback-only Devnet nodes and stops all of them on `close()`.
 * The binary is `starknet-devnet` on PATH unless `DEVNET_BIN` is set.
 */
export class DevnetPool {
  /** @type {import('node:child_process').ChildProcess[]} */
  #children = [];

  constructor(binary = process.env.DEVNET_BIN ?? 'starknet-devnet') {
    this.binary = binary;
  }

  /**
   * @param {{accounts?: number}} [options] Number of predeployed accounts.
   * @returns {Promise<DevnetNode>}
   */
  async start({accounts: accountCount = 3} = {}) {
    const port = await freePort();
    const args = ['--host', HOST, '--port', String(port), '--accounts', String(accountCount), ...DETERMINISTIC_FLAGS];
    const child = spawn(this.binary, args, {
      stdio: ['ignore', 'ignore', 'pipe']
    });
    this.#children.push(child);

    let stderr = '';
    /** @type {string | null} */
    let failure = null;
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
    child.once('error', error => { failure = error.message; });
    // 'close' fires after stderr is drained, so the tail is complete when we report it.
    child.once('close', code => { failure ??= `exited with code ${code}`; });

    const url = `http://${HOST}:${port}/rpc`;
    let predeployed;
    try {
      predeployed = await waitForAccounts(url, accountCount, () => failure);
    } catch (error) {
      const detail = [/** @type {Error} */ (error).message, stderr.trim()].filter(Boolean).join('. ');
      throw new Error(`Local Devnet failed to start: ${detail}`);
    }

    const provider = new RpcProvider({nodeUrl: url});
    const accounts = predeployed.slice(0, accountCount).map(({address, private_key: signer}) =>
      new Account({provider, address, signer, cairoVersion: '1'}));
    return {
      url,
      provider,
      accounts,
      call: (method, params) => rpc(url, method, params),
      stop: () => {
        this.#children = this.#children.filter(other => other !== child);
        return terminate(child);
      }
    };
  }

  /**
   * Starts a node restored from a `devnet_dump` snapshot.
   * @param {unknown} dump
   * @param {{accounts?: number}} [options]
   */
  async fromSnapshot(dump, options) {
    const node = await this.start(options);
    await node.call('devnet_load', {dump});
    return node;
  }

  /** Stops every node still running. Resolves once they have exited. */
  async close() {
    const children = this.#children;
    this.#children = [];
    await Promise.all(children.map(terminate));
  }
}

/**
 * Kills a child process and resolves once it has exited.
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<void>}
 */
function terminate(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    child.once('exit', () => resolve());
    child.kill();
  });
}

/**
 * Polls until the node lists its predeployed accounts.
 * @param {string} url
 * @param {number} count
 * @param {() => string | null} failure Reports why the process can no longer answer.
 * @returns {Promise<{address: string, private_key: string}[]>}
 */
async function waitForAccounts(url, count, failure) {
  let lastError = 'no answer';
  for (let attempt = 0; attempt < STARTUP_ATTEMPTS; attempt++) {
    const failed = failure();
    if (failed) throw new Error(failed);
    try {
      const accounts = await rpc(url, 'devnet_getPredeployedAccounts');
      if (Array.isArray(accounts) && accounts.length >= count) return accounts;
      lastError = `expected ${count} predeployed accounts`;
    } catch (error) {
      const {message, cause} = /** @type {Error & {cause?: Error}} */ (error);
      lastError = cause?.message ?? message;
    }
    await delay(STARTUP_POLL_MS);
  }
  throw new Error(`timed out after ${STARTUP_ATTEMPTS * STARTUP_POLL_MS} ms (${lastError})`);
}
