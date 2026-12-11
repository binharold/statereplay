// Minimal stand-in for `starknet-devnet`: serves the predeployed accounts (honouring
// --accounts) and an in-memory devnet_load/devnet_dump pair.
// FAKE_DEVNET_MODE=crash exits immediately to exercise startup failure handling.
import {createServer} from 'node:http';

if (process.env.FAKE_DEVNET_MODE === 'crash') {
  process.stderr.write('fake devnet: boom\n');
  process.exit(3);
}

const flag = name => process.argv[process.argv.indexOf(name) + 1];
const accounts = Array.from({length: Number(flag('--accounts'))}, (_, index) => ({
  address: '0x' + (index + 1).toString(16),
  private_key: '0x' + (index + 11).toString(16)
}));
let dump = null;

const methods = {
  devnet_getPredeployedAccounts: () => accounts,
  devnet_load: params => { dump = params.dump; return null; },
  devnet_dump: () => dump
};

createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', () => {
    const {id, method, params} = JSON.parse(body);
    const payload = Object.hasOwn(methods, method)
      ? {jsonrpc: '2.0', id, result: methods[method](params)}
      : {jsonrpc: '2.0', id, error: {code: -32601, message: 'Method not found'}};
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(payload));
  });
}).listen(Number(flag('--port')), '127.0.0.1');
