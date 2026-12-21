// Run with a private workload binding file from pnpm hosted:local.
import { readFileSync } from 'node:fs';
import { createConfigClient, createHostedCnos, createKaaVault } from '@kitsy/cnos/hosted';

const load = () => JSON.parse(readFileSync(process.argv[2], 'utf8'));
const initial = load();
function bind(service) {
  const { origin, tenant, workspace } = initial[service];
  return { origin, tenant, workspace, allowLoopbackHTTP: true, token: () => load()[service].token };
}
try {
  const runtime = await createHostedCnos({
    root: initial.root,
    workspace: 'api',
    profile: 'prod',
    keys: ['value.server.port', 'secret.app.token'],
    config: createConfigClient(bind('config')),
    vaults: { fixture: createKaaVault('fixture', bind('vault')) },
  });
  const port = await runtime.value('server.port');
  const secret = await runtime.secret('app.token');
  if (port !== 9443 || !secret) throw Error();
  console.log('Hosted port', port, 'and secret read successfully. Secret withheld.');
} catch {
  console.error('Hosted read failed. Check that the local session is running.');
  process.exitCode = 1;
}
