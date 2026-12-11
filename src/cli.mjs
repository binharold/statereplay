import {compareReplay} from './replay.mjs';
import {model, probes, steps} from '../examples/scenario.mjs';

try {
  if (process.argv.slice(2).some(a => !['--broken', '--json'].includes(a))) throw Error('Usage: npm run demo -- [--broken] [--json]');
  const report = await compareReplay({before: model(), after: model({dropAllowance: process.argv.includes('--broken')}), probes, steps});
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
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
