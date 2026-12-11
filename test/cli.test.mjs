import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const run = (...args) => spawnSync(process.execPath,['src/cli.mjs','--json','--fixture',...args],{encoding:'utf8'});

test('demo JSON exercises both migrations through the CLI', () => {
  assert.equal(run('examples/demo.json').status,0);
  const result = run('examples/demo.json','--broken');
  assert.equal(result.status,1);
  const checks = JSON.parse(result.stdout).checks;
  const spend = checks.find(c => c.phase === 'spend' && c.id === 'receipt');
  assert.deepEqual([spend.before.status,spend.after.status],['OK','REVERT']);
});

test('unknown keys remain unchecked and malformed input exits 2', t => {
  const dir = mkdtempSync(join(tmpdir(),'statereplay-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'input.json');
  const data = {balances:{alice:'17'}, allowances:[], probes:[{id:'missing',call:'balance_of',args:['bob']}], steps:[]};
  writeFileSync(file,JSON.stringify(data));
  const result = run(file);
  assert.equal(result.status,1);
  assert.equal(JSON.parse(result.stdout).checks[0].status,'NOT_CHECKED');
  data.balances.alice = -1;
  writeFileSync(file,JSON.stringify(data));
  assert.equal(run(file).status,2);
  assert.equal(run(join(dir,'absent.json')).status,2);
});
