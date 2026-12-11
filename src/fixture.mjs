import {readFile} from 'node:fs/promises';

const reads = new Map([['balance_of',1], ['allowance',2], ['total_supply',0]]);
const writes = new Map([['transfer',2], ['approve',2], ['transfer_from',3]]);
const actor = value => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value);
const amount = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
const label = value => typeof value === 'string' && value.trim().length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function requireValue(condition, message) {
  if (!condition) throw Error('Invalid fixture: ' + message);
}

export async function loadFixture(path) {
  const data = JSON.parse(await readFile(path,'utf8'));
  requireValue(object(data) && object(data.balances) && Array.isArray(data.allowances), 'expected balances and allowances');
  const inventory = new Set(Object.keys(data.balances));
  for (const [name, value] of Object.entries(data.balances))
    requireValue(actor(name) && amount(value), 'invalid balance for ' + name);
  const pairs = new Set();
  for (const row of data.allowances) {
    requireValue(object(row) && inventory.has(row.owner) && inventory.has(row.spender) && amount(row.amount), 'invalid allowance');
    const key = row.owner + ':' + row.spender;
    requireValue(!pairs.has(key), 'duplicate allowance ' + key);
    pairs.add(key);
  }
  function records(rows, isStep) {
    requireValue(Array.isArray(rows), 'expected probes and steps arrays');
    const ids = new Set();
    const calls = isStep ? writes : reads;
    return rows.map(row => {
      requireValue(object(row) && label(row.id) && !ids.has(row.id), 'invalid or duplicate record id');
      ids.add(row.id);
      if (Object.hasOwn(row,'skip')) {
        requireValue(label(row.skip) && !Object.hasOwn(row,'call'), 'invalid skip for ' + row.id);
        return {id:row.id, skip:row.skip};
      }
      requireValue(label(row.call) && Array.isArray(row.args) && row.args.every(x => typeof x === 'string'), row.id);
      if (isStep) requireValue(actor(row.caller), row.id + ' caller');
      const skipped = {id:row.id, skip:'Outside fixture inventory or supported calls.'};
      if (!calls.has(row.call)) return skipped;
      requireValue(row.args.length === calls.get(row.call), row.id + ' argument count');
      const actors = isStep ? [row.caller,...row.args.slice(0,-1)] : row.args;
      requireValue(actors.every(actor) && (!isStep || amount(row.args.at(-1))), row.id + ' arguments');
      if (!actors.every(a => inventory.has(a))) return skipped;
      const [first,second] = row.args;
      const pair = row.call === 'allowance' ? [first,second] :
        row.call === 'approve' ? [row.caller,first] :
        row.call === 'transfer_from' ? [first,row.caller] : null;
      if (pair && !pairs.has(pair.join(':'))) return skipped;
      return row;
    });
  }
  return {balances:data.balances, allowances:data.allowances, probes:records(data.probes,false), steps:records(data.steps,true)};
}
