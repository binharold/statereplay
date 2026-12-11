import {parseArgs} from 'node:util';
import {loadFixture} from './fixture.mjs';
import {compareReplay} from './replay.mjs';
import {model, probes, steps} from '../examples/scenario.mjs';

try {
  const {values} = parseArgs({options:{fixture:{type:'string'}, broken:{type:'boolean'}, json:{type:'boolean'}}});
  const fixture = values.fixture === undefined ? {probes,steps} : await loadFixture(values.fixture);
  const report = await compareReplay({...fixture, before:model(fixture), after:model({...fixture,dropAllowance:values.broken})});
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log('In-memory demo (not Devnet): ' + report.status);
    for (const c of report.checks.filter(x => x.status !== 'PASS')) {
      console.log(c.status, c.phase, c.id, c.reason ?? (JSON.stringify(c.before) + ' → ' + JSON.stringify(c.after)));
    }
    console.log(report.coverage);
  }
  process.exitCode = report.status === 'PASS' ? 0 : 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
