import {isDeepStrictEqual} from 'node:util';

/**
 * Adapter contract: read(probe) returns application values;
 * execute(step) returns normalized {status, events}, and throws on infrastructure errors.
 */
export async function compareReplay({before, after, probes, steps}) {
  const checks = [];
  const compare = (phase, id, a, b) =>
    checks.push({phase, id, status: isDeepStrictEqual(a, b) ? 'PASS' : 'DIFF', before: a, after: b});
  async function inspect(phase) {
    for (const probe of probes) {
      if (probe.skip) {
        checks.push({phase, id: probe.id, status: 'NOT_CHECKED', reason: probe.skip});
        continue;
      }
      const [a, b] = await Promise.all([before.read(probe), after.read(probe)]);
      compare(phase, probe.id, a, b);
    }
  }
  await inspect('after-migration');
  for (const step of steps) {
    if (step.skip) {
      checks.push({phase:step.id, id:'receipt', status:'NOT_CHECKED', reason:step.skip});
      continue;
    }
    const [a, b] = await Promise.all([before.execute(step), after.execute(step)]);
    compare(step.id, 'receipt', a, b);
    await inspect(step.id);
  }
  const diff = checks.filter(x => x.status === 'DIFF').length;
  const observed = checks.filter(x => x.status === 'PASS').length;
  return {
    status: diff ? 'DIFF' : observed ? 'PASS' : 'NOT_CHECKED',
    coverage: 'Explicit probes only; coverage outside the supplied keys is unknown.',
    checks
  };
}
