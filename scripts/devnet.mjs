import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {Account, RpcProvider} from 'starknet';
import {probes, steps} from '../examples/scenario.mjs';
import {compareReplay} from '../src/replay.mjs';

const processes = [];
const asInt = x => BigInt(x).toString();
const num = x => BigInt(x).toString();
async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({jsonrpc:'2.0', id:1, method, params}),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw Error('RPC HTTP ' + res.status);
  const payload = await res.json();
  if (payload.error) throw Error(method + ': ' + JSON.stringify(payload.error));
  return payload.result;
}

async function init() {
  const listener = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => listener.once('listening', resolve).once('error', reject));
  const {port} = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.env.DEVNET_BIN ?? 'starknet-devnet', [
    '--host','127.0.0.1','--port',String(port),'--seed','42','--accounts','3','--start-time','1700000000'
  ], {stdio:['ignore','ignore','pipe']});
  processes.push(child);
  let errors = '';
  child.stderr.on('data', buf => { errors = (errors + buf).slice(-1500); });
  child.once('error', err => { errors = err.message; });
  const base = 'http://127.0.0.1:' + port;
  const url = base + '/rpc';
  let list, lastError;
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null || errors.startsWith('spawn ')) break;
    try {
      list = await rpc(url, 'devnet_getPredeployedAccounts');
      break;
    } catch (error) { lastError = error.cause?.message ?? error.message; }
    await delay(50);
  }
  if (!Array.isArray(list) || list.length < 3) throw Error('Local Devnet failed to start: ' + lastError + ' ' + errors);
  const provider = new RpcProvider({nodeUrl:url});
  const accounts = Object.fromEntries(['alice','bob','carol'].map((name,i) => [
    name, new Account({provider, address:list[i].address, signer:list[i].private_key, cairoVersion:'1'})
  ]));
  return {url, provider, accounts};
}

const resourceBounds = Object.fromEntries(['l1_gas','l2_gas','l1_data_gas'].map(kind =>
  [kind,{max_amount: 10000000n,max_price_per_unit: 10000000000n}]));
function adapter({provider, accounts}, address) {
  const args = values => values.map(x => accounts[x]?.address ?? x);
  return {
    async execute({call, caller, args: inputs}) {
      const actor = accounts[caller];
      if (!actor) throw Error('Unknown fixture caller: ' + caller);
      const tx = await actor.execute({contractAddress:address,entrypoint:call,calldata:args(inputs)}, {resourceBounds,tip:0});
      const receipt = await provider.waitForTransaction(tx.transaction_hash, {retryInterval:50});
      if (receipt.isReverted()) return {status:'REVERT',events:[]};
      if (!receipt.isSuccess()) throw Error('Unexpected receipt for ' + call);
      const events = receipt.events.filter(e => asInt(e.from_address) === asInt(address))
        .map(e => ({keys:e.keys.map(num),data:e.data.map(num)}));
      return {status:'OK',events};
    },
    async read({call,args:inputs}) {
      const result = await provider.callContract({contractAddress:address,entrypoint:call,calldata:args(inputs)});
      assert.equal(result.length, 1);
      return asInt(result[0]);
    }
  };
}

try {
  const dir = new URL('../contracts/target/dev/',import.meta.url);
  const fixture = 'replay_fixture_ReplayToken';
  const [contract,casm] = await Promise.all(['.contract_class.json','.compiled_contract_class.json']
    .map(s => readFile(new URL(fixture+s,dir),'utf8').then(JSON.parse)));
  const a = await init();
  const deployment = await a.accounts.alice.declareAndDeploy({
    contract,casm,constructorCalldata:[a.accounts.alice.address]
  },{retryInterval:50});
  const address = deployment.deploy.contract_address;
  const before = adapter(a,address);
  assert.equal((await before.execute({caller:'alice',call:'approve',args:['bob','30']})).status,'OK');
  const dump = await rpc(a.url,'devnet_dump');
  const b = await init();
  const c = await init();
  await rpc(b.url,'devnet_load',{dump});
  await rpc(c.url,'devnet_load',{dump});
  const good = adapter(b,address);
  const broken = adapter(c,address);
  for (const [instance, copy] of [[good,'1'],[broken,'0']]) {
    assert.equal((await instance.execute({caller:'alice',call:'migrate',args:['alice','bob',copy]})).status,'OK');
  }
  // Separate baseline for the second comparison so replay never sees previous calls.
  const base = await init();
  await rpc(base.url,'devnet_load',{dump});
  const matched = await compareReplay({before,after:good,probes,steps});
  const regression = await compareReplay({before:adapter(base,address),after:broken,probes,steps});
  assert.equal(matched.status,'PASS');
  assert.equal(regression.status,'DIFF');
  const omitted = regression.checks.find(x => x.status==='DIFF');
  assert.deepEqual(omitted,{phase:'after-migration',id:'allowance(alice,bob)',status:'DIFF',before:'30',after:'0'});
  const spender = regression.checks.find(x => x.phase==='spend' && x.id==='receipt');
  assert.equal(spender.before.status,'OK');
  assert.equal(spender.after.status,'REVERT');
  console.log('Devnet: corrected migration PASS');
  console.log('Devnet: broken migration DIFF: allowance(alice,bob) 30 -> 0; transfer_from OK -> REVERT');
  console.log(regression.coverage);
} finally {
  for (const child of processes) child.kill();
}
