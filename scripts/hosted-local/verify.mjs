import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  createConfigClient,
  createHostedCnos,
  createKaaVault,
  pinnedSelection,
  SECRET,
} from '../../packages/cnos/dist/hosted/index.js';

// Run against real origins. Never include response objects in assertion failures.
function check(ok) {
  if (!ok) throw Error();
}
async function expectCode(fn, code) {
  try {
    await fn();
  } catch (error) {
    check(error.code === code);
    return;
  }
  throw Error();
}
export async function verify(settings, kaa, config, rotate, sample) {
  const bind = (source) => ({ ...source, allowLoopbackHTTP: true, token: () => source.token });
  const cfg = createConfigClient(bind(settings.config));
  const vault = createKaaVault('fixture', bind(settings.vault));
  const keys = ['value.server.port', 'secret.app.token'];
  const selection = pinnedSelection(settings.root, 'api', 'prod', keys);
  const result = await cfg.readConfig(selection);
  const secret = result.secret_refs['secret.app.token'];
  check(secret.ref === kaa.selector);
  await expectCode(
    () => cfg.readConfig({ ...selection, keys: [...keys, 'value.app.host'] }),
    'denied',
  );
  let access;
  const runtime = await createHostedCnos({
    root: settings.root,
    workspace: 'api',
    profile: 'prod',
    keys,
    config: cfg,
    vaults: { fixture: vault },
    onAccess: (id) => {
      access = id;
    },
  });
  check(!access && (await runtime.require(keys[0])) === 9443);
  const first = await runtime.secret('app.token');
  check(createHash('sha256').update(first).digest('hex') === kaa.expected);
  const attempt = {
    contract: SECRET,
    tenant_account: selection.tenant_account,
    workspace: selection.workspace,
    secret,
    access_id: access,
  };
  await expectCode(() => vault.readSecret(attempt), 'conflict');
  const cjs = createRequire(import.meta.url)('../../packages/cnos/dist/hosted/index.cjs');
  const direct = cjs.createKaaVault('fixture', bind(settings.vault));
  check((await direct.readText({ ...attempt, access_id: cjs.newAccessID() })) === first);
  console.log('PASS exact descriptor, mixed grants, ESM and CJS, replay refusal');
  const previousVault = settings.vault.token;
  const previousConfig = settings.config.token;
  await rotate(async () => {
    await sample();
    const current = settings.vault.token;
    settings.vault.token = previousVault;
    check((await runtime.secret('app.token')) === first);
    settings.vault.token = current;
  });
  settings.vault.token = previousVault;
  await expectCode(() => runtime.secret('app.token'), 'denied');
  settings.vault.token = kaa.first.token;
  settings.config.token = previousConfig;
  await expectCode(() => runtime.value('server.port'), 'denied');
  settings.config.token = config.first.token;
  check((await runtime.secret('app.token')) === first);
  const last = access;
  await config.disable();
  await expectCode(() => runtime.value('server.port'), 'denied');
  await expectCode(() => runtime.secret('app.token'), 'denied');
  check(last === access);
  console.log('PASS fresh process, rotation overlap, live revocation and membership disablement');
}
