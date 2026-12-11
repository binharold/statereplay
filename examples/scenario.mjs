export const probes = [
  {id: 'balance(alice)', call: 'balance_of', args: ['alice']},
  {id: 'balance(carol)', call: 'balance_of', args: ['carol']},
  {id: 'allowance(alice,bob)', call: 'allowance', args: ['alice', 'bob']},
  {id: 'total_supply()', call: 'total_supply', args: []},
  {id: 'other mapping keys', skip: 'No inventory outside the fixture.'}
];
export const steps = [
  {id: 'spend', caller: 'bob', call: 'transfer_from', args: ['alice', 'carol', '10']},
  {id: 'approve', caller: 'alice', call: 'approve', args: ['bob', '5']},
  {id: 'transfer', caller: 'alice', call: 'transfer', args: ['carol', '2']},
  {id: 'over-allowance', caller: 'bob', call: 'transfer_from', args: ['alice', 'carol', '6']}
];

export function model({dropAllowance = false, balances: initial = {alice:'100',carol:'0'}, allowances = [{owner:'alice',spender:'bob',amount:'30'}]} = {}) {
  const balances = new Map(Object.entries(initial).map(([name,value]) => [name,BigInt(value)]));
  const supply = [...balances.values()].reduce((a,b) => a+b,0n);
  const limits = new Map(allowances.map(row => [row.owner + ':' + row.spender, dropAllowance ? 0n : BigInt(row.amount)]));
  const balance = actor => balances.get(actor) ?? 0n;
  return {
    async read({call, args}) {
      if (call === 'balance_of') return String(balance(args[0]));
      if (call === 'allowance') return String(limits.get(args.join(':')) ?? 0n);
      if (call === 'total_supply') return String(supply);
      throw Error('Unknown read: ' + call);
    },
    async execute({call, caller, args}) {
      const amount = BigInt(args.at(-1));
      const revert = reason => ({status: 'REVERT', reason, events: []});
      if (call === 'approve') {
        limits.set(caller + ':' + args[0],amount);
        return {status: 'OK', events: [['Approval', caller, args[0], String(amount)]]};
      }
      if (call !== 'transfer' && call !== 'transfer_from') throw Error('Unknown step: ' + call);
      const delegated = call === 'transfer_from';
      const from = delegated ? args[0] : caller;
      const to = delegated ? args[1] : args[0];
      const key = from + ':' + caller;
      const allowance = limits.get(key) ?? 0n;
      if (delegated && allowance < amount) return revert('ALLOWANCE');
      if (balance(from) < amount) return revert('BALANCE');
      if (delegated) limits.set(key,allowance - amount);
      balances.set(from,balance(from) - amount);
      balances.set(to,balance(to) + amount);
      return {status: 'OK', events: [['Transfer', from, to, String(amount)]]};
    }
  };
}
