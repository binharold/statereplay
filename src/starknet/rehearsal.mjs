import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {mapConcurrent} from '../core/concurrency.mjs';
import {DEFAULT_CONCURRENCY, compareReplay, invocationsOf} from '../core/replay.mjs';
import {accountRef} from '../core/validation.mjs';
import {createStarknetAdapter} from './adapter.mjs';
import {DevnetPool} from './devnet.mjs';
import {parseFeltLiteral, toDecimal, toHex} from './felt.mjs';
import {contractHistory} from './history.mjs';
import {CLASS_REF_PREFIX, CONTRACT_REF, MIGRATION_PHASE, inFlightPhase} from './spec.mjs';
import {storageAudit} from './storage-audit.mjs';

/**
 * @typedef {import('./spec.mjs').RehearsalSpec} RehearsalSpec
 * @typedef {import('./devnet.mjs').DevnetNode} DevnetNode
 * @typedef {import('./adapter.mjs').StarknetAdapter} StarknetAdapter
 * @typedef {import('../core/replay.mjs').Report} Report
 * @typedef {import('../core/replay.mjs').Step} Step
 * @typedef {import('../core/replay.mjs').Audit} Audit
 * @typedef {import('../core/replay.mjs').Observation} Observation
 * @typedef {import('../core/replay.mjs').Probe} Probe
 * @typedef {{contract: any, casm: any}} Artifacts
 * @typedef {{address: string, classHashes: Record<string, string>, abi: any[]}} Deployment
 */

const RETRY_INTERVAL_MS = 50;
const PLAN_CONCURRENCY = 2;

/**
 * @param {Record<string, string>} contracts Contract name → artifact path prefix.
 * @returns {Promise<Record<string, Artifacts>>}
 */
async function loadArtifacts(contracts) {
  const read = file => readFile(file, 'utf8').then(JSON.parse);
  const entries = await Promise.all(Object.entries(contracts).map(async ([name, prefix]) => {
    try {
      const [contract, casm] = await Promise.all([read(`${prefix}.contract_class.json`), read(`${prefix}.compiled_contract_class.json`)]);
      return [name, {contract, casm}];
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
      throw new Error(`artifacts for ${name} not found at ${prefix}.contract_class.json; build the contracts first (scarb build)`);
    }
  }));
  return Object.fromEntries(entries);
}

const abiOf = ({contract}) => (typeof contract.abi === 'string' ? JSON.parse(contract.abi) : contract.abi ?? []);
const outcome = receipt => (receipt.status === 'OK' ? 'OK' : `REVERT${receipt.reason ? `: ${receipt.reason}` : ''}`);
/** Every calldata argument of the given transactions. */
const argumentsOf = steps => steps.flatMap(step => invocationsOf(step).flatMap(invocation => invocation.args));
/** getStorageAt answers a bare felt or `{value, last_update_block}` depending on the RPC version. */
const storageValue = result => toDecimal(typeof result === 'object' && result !== null ? result.value : result);

/**
 * One deployed baseline, snapshotted once and restored into fresh Devnet nodes for
 * every plan. Create it with {@link Rehearsal.prepare}.
 */
export class Rehearsal {
  /**
   * @param {object} state
   * @param {RehearsalSpec} state.spec
   * @param {DevnetPool} state.pool
   * @param {unknown} state.dump Devnet snapshot of the prepared baseline.
   * @param {Deployment} state.deployment
   * @param {import('./history.mjs').ContractHistory} state.baseline Storage written up to the snapshot.
   * @param {string[]} state.seedCalldata Felts used while building the baseline.
   */
  constructor({spec, pool, dump, deployment, baseline, seedCalldata}) {
    this.spec = spec;
    this.pool = pool;
    this.dump = dump;
    this.deployment = deployment;
    this.baseline = baseline;
    this.seedCalldata = seedCalldata;
  }

  /** The deployed contract's address. */
  get address() {
    return this.deployment.address;
  }

  /**
   * Declares every contract, deploys the spec's contract, runs the setup calls and
   * snapshots the result.
   * @param {RehearsalSpec} spec
   * @param {{pool: DevnetPool, onProgress?: (message: string) => void}} options
   */
  static async prepare(spec, {pool, onProgress = () => {}}) {
    const artifacts = await loadArtifacts(spec.contracts);
    onProgress('Starting the baseline node');
    const seed = await pool.start({accounts: spec.accounts.length});
    try {
      const accounts = bindAccounts(spec, seed);
      const deployer = accounts[spec.deploy.caller];

      /** @type {Record<string, string>} */
      const classHashes = {};
      for (const [name, {contract, casm}] of Object.entries(artifacts)) {
        onProgress(`Declaring ${name}`);
        const declared = await deployer.declareIfNot({contract, casm}, {tip: 0});
        if (declared.transaction_hash) {
          await seed.provider.waitForTransaction(declared.transaction_hash, {retryInterval: RETRY_INTERVAL_MS});
        }
        classHashes[name] = toHex(declared.class_hash);
      }

      onProgress(`Deploying ${spec.deploy.contract}`);
      const constructorCalldata = spec.deploy.constructor.map(resolver(accounts, classHashes, null));
      const deployed = await deployer.deployContract(
        {classHash: classHashes[spec.deploy.contract], constructorCalldata},
        {tip: 0, retryInterval: RETRY_INTERVAL_MS}
      );
      /** @type {Deployment} */
      const deployment = {
        address: toHex(deployed.contract_address),
        classHashes,
        abi: Object.values(artifacts).flatMap(abiOf)
      };

      const token = adapterFor(spec, deployment, seed);
      for (const call of spec.setup) {
        onProgress(`Setup ${call.id}`);
        const receipt = await token.execute(call);
        if (receipt.status !== 'OK') throw new Error(`setup call ${call.id} failed: ${outcome(receipt)}`);
      }

      const snapshotBlock = await seed.provider.getBlockNumber();
      const dump = await seed.call('devnet_dump');
      const baseline = await contractHistory(seed.provider, deployment.address, {fromBlock: 0, toBlock: snapshotBlock});
      const resolve = resolver(accounts, classHashes, deployment.address);
      const seedCalldata = [...spec.deploy.constructor, ...argumentsOf(spec.setup)].map(resolve);
      return new Rehearsal({spec, pool, dump, deployment, baseline, seedCalldata});
    } finally {
      await seed.stop();
    }
  }

  /** Starts a fresh node holding the prepared baseline. */
  restore() {
    return this.pool.fromSnapshot(this.dump, {accounts: this.spec.accounts.length});
  }

  /**
   * An adapter for the contract on `node`, resolving the spec's references.
   * @param {DevnetNode} node
   * @returns {StarknetAdapter}
   */
  adapter(node) {
    return adapterFor(this.spec, this.deployment, node);
  }

  /**
   * Runs one plan on a restored node and compares it with an untouched baseline.
   * @param {string} name
   * @param {{concurrency?: number, onProgress?: (message: string) => void}} [options]
   * @returns {Promise<Report>}
   */
  async runPlan(name, {concurrency, onProgress = () => {}} = {}) {
    assertPlan(this.spec, name);
    const plan = this.spec.plans[name];
    onProgress(`Plan ${name}: restoring two nodes`);
    const [baselineNode, migratedNode] = await Promise.all([this.restore(), this.restore()]);
    try {
      const before = this.adapter(baselineNode);
      const after = this.adapter(migratedNode);
      const startBlock = (await migratedNode.provider.getBlockNumber()) + 1;

      onProgress(`Plan ${name}: migrating`);
      const migration = await this.#migrate(plan, before, after, concurrency ?? DEFAULT_CONCURRENCY);
      const audits = migration.audits;
      if (!migration.completed) {
        // Nothing else ran, so only acceptances for the plan's own transactions can apply.
        const acceptedDiffs = this.spec.acceptedDiffs.filter(entry => entry.phase === MIGRATION_PHASE);
        return compareReplay({before, after, probes: [], steps: [], audits, acceptedDiffs});
      }

      const latest = await migratedNode.provider.getBlockNumber();
      const history = await contractHistory(migratedNode.provider, this.address, {fromBlock: startBlock, toBlock: latest});
      if (history.replacedClass !== null) migration.notes.unshift(this.#describeUpgrade(history.replacedClass));
      if (this.spec.storage) audits.push(this.#storageAudit(migratedNode, after, plan, history.writes));

      onProgress(`Plan ${name}: comparing`);
      return await compareReplay({
        before,
        after,
        probes: this.spec.probes,
        steps: this.spec.steps,
        acceptedDiffs: this.spec.acceptedDiffs,
        audits,
        concurrency
      });
    } finally {
      await Promise.all([baselineNode.stop(), migratedNode.stop()]);
    }
  }

  /**
   * Runs the plan's transactions in order on the migrated node and stops at the first
   * revert. Each transaction is a `migration` check that expects `OK`.
   *
   * After every transaction but the last, the probes are read on both nodes, in a phase
   * named after it (`after #1 upgrade`). Users can read and transact in every block, so
   * a difference there is state they can see while the migration is half done.
   *
   * @param {Step[]} plan
   * @param {StarknetAdapter} before
   * @param {StarknetAdapter} after
   * @param {number} concurrency
   */
  async #migrate(plan, before, after, concurrency) {
    const probes = /** @type {Probe[]} */ (this.spec.probes.filter(probe => !('skip' in probe)));
    const read = adapter => mapConcurrent(probes, concurrency, probe => adapter.read(probe));
    /** @type {Observation[]} */
    const receipts = [];
    /** @type {{phase: string, observations: Observation[]}[]} */
    const windows = [];
    /** @type {string[]} */
    const notes = [];
    /** @type {unknown[] | undefined} */
    let baseline;
    let completed = true;

    for (const [index, step] of plan.entries()) {
      const receipt = await after.execute(step);
      receipts.push({id: step.id, before: 'OK', after: outcome(receipt)});
      if (receipt.status !== 'OK') {
        completed = false;
        notes.push(`The plan stopped at ${step.id}; nothing after it ran or was compared.`);
        break;
      }
      if (index === plan.length - 1 || probes.length === 0) continue;
      baseline ??= await read(before);
      const current = await read(after);
      windows.push({
        phase: inFlightPhase(step),
        observations: probes.map((probe, i) => ({id: probe.id, before: baseline?.[i], after: current[i]}))
      });
    }
    if (windows.length > 0) notes.push(describeWindows(windows, receipts.length, this.spec.acceptedDiffs));

    /** @type {(phase: string, observations: Observation[], notes?: string[]) => Audit} */
    const audit = (phase, observations, auditNotes = []) => ({phase, run: async () => ({observations, notes: auditNotes})});
    return {
      audits: [audit(MIGRATION_PHASE, receipts, notes), ...windows.map(({phase, observations}) => audit(phase, observations))],
      notes,
      completed
    };
  }

  #describeUpgrade(classHash) {
    const {classHashes} = this.deployment;
    const nameOf = hash => Object.keys(classHashes).find(name => toDecimal(classHashes[name]) === toDecimal(hash));
    const target = nameOf(classHash) ?? toHex(classHash);
    return `Class replaced: ${this.spec.deploy.contract} → ${target}.`;
  }

  /**
   * @param {DevnetNode} node
   * @param {StarknetAdapter} adapter
   * @param {Step[]} plan
   * @param {Map<string, string>} migrationWrites
   */
  #storageAudit(node, adapter, plan, migrationWrites) {
    const storage = /** @type {NonNullable<RehearsalSpec['storage']>} */ (this.spec.storage);
    const resolve = resolver(bindAccounts(this.spec, node), this.deployment.classHashes, this.address);
    // Map keys are hashed, so only keys we can name are decodable: every account, the
    // contract, zero, the spec's extra keys and every felt the deployment and plan used.
    const candidateKeys = [
      '0',
      this.address,
      ...node.accounts.map(account => account.address),
      ...storage.keys.map(resolve),
      ...this.seedCalldata,
      ...argumentsOf(plan).map(resolve)
    ];
    return storageAudit({
      layout: storage.layout,
      moves: storage.moves,
      baseline: this.baseline.writes,
      migrationWrites,
      candidateKeys,
      label: adapter.label,
      readAfter: async slot => storageValue(await node.provider.getStorageAt(this.address, toHex(slot)))
    });
  }
}

/**
 * Summarizes the reads taken between the plan's transactions. Differences the spec
 * accepts do not count as exposure.
 * @param {{phase: string, observations: Observation[]}[]} windows
 * @param {number} transactions How many of the plan's transactions ran.
 * @param {import('../core/replay.mjs').AcceptedDiff[]} acceptedDiffs
 */
function describeWindows(windows, transactions, acceptedDiffs) {
  const accepted = (phase, id) => acceptedDiffs.some(entry => entry.id === id && (entry.phase ?? phase) === phase);
  const reads = windows.reduce((total, {observations}) => total + observations.length, 0);
  const exposed = windows.flatMap(({phase, observations}) => observations
    .filter(({id, before, after}) => !isDeepStrictEqual(before, after) && !accepted(phase, id)));
  const between = `between the plan's ${transactions} transactions`;
  if (exposed.length === 0) return `In flight: all ${reads} reads ${between} match the baseline.`;
  return `In flight: ${exposed.length} of ${reads} reads ${between} differ from the baseline, so users can see ` +
    'a half-migrated contract. Run the plan as one multicall transaction, or pause the contract while it runs.';
}

/**
 * An adapter for the deployed contract on `node` that resolves the spec's references
 * and shows the contract's own address as `contract`.
 * @param {RehearsalSpec} spec
 * @param {Deployment} deployment
 * @param {DevnetNode} node
 * @returns {StarknetAdapter}
 */
function adapterFor(spec, {address, classHashes, abi}, node) {
  const accounts = bindAccounts(spec, node);
  return createStarknetAdapter({
    provider: node.provider,
    accounts,
    address,
    abi,
    resolveArg: resolver(accounts, classHashes, address),
    names: {[toDecimal(address)]: 'contract'}
  });
}

/**
 * @param {RehearsalSpec} spec
 * @param {DevnetNode} node
 * @returns {Record<string, import('starknet').Account>}
 */
function bindAccounts(spec, node) {
  return Object.fromEntries(spec.accounts.map((name, index) => [name, node.accounts[index]]));
}

/**
 * Turns spec arguments into calldata felts.
 * @param {Record<string, import('starknet').Account>} accounts
 * @param {Record<string, string>} classHashes
 * @param {string | null} address The contract address, once deployed.
 * @returns {(arg: string) => string}
 */
function resolver(accounts, classHashes, address) {
  return arg => {
    const account = accountRef(arg);
    if (account !== null) return accounts[account].address;
    if (arg.startsWith(CLASS_REF_PREFIX)) return classHashes[arg.slice(CLASS_REF_PREFIX.length)];
    if (arg === CONTRACT_REF) {
      if (address === null) throw new Error(`${CONTRACT_REF} cannot be used before the contract is deployed`);
      return address;
    }
    const felt = parseFeltLiteral(arg);
    if (felt === null) throw new Error(`not a felt: ${arg}`);
    return felt;
  };
}

/**
 * @param {RehearsalSpec} spec
 * @param {string} name
 */
function assertPlan(spec, name) {
  if (!Object.hasOwn(spec.plans, name)) {
    throw new Error(`unknown plan "${name}" (expected one of ${Object.keys(spec.plans).join(', ')})`);
  }
}

/**
 * Prepares the baseline once, then rehearses each plan against it.
 * @param {RehearsalSpec} spec
 * @param {object} [options]
 * @param {string[]} [options.plans] Plans to run (default: all).
 * @param {DevnetPool} [options.pool] Reuses a pool; otherwise one is created and closed.
 * @param {number} [options.concurrency]
 * @param {(message: string) => void} [options.onProgress]
 * @returns {Promise<Record<string, Report>>}
 */
export async function rehearse(spec, {plans = Object.keys(spec.plans), pool, concurrency, onProgress} = {}) {
  for (const name of plans) assertPlan(spec, name);
  const devnet = pool ?? new DevnetPool();
  try {
    const rehearsal = await Rehearsal.prepare(spec, {pool: devnet, onProgress});
    const reports = await mapConcurrent(plans, PLAN_CONCURRENCY, name => rehearsal.runPlan(name, {concurrency, onProgress}));
    return Object.fromEntries(plans.map((name, index) => [name, reports[index]]));
  } finally {
    if (!pool) await devnet.close();
  }
}
