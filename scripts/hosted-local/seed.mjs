// Only the launcher sees bootstrap credentials. All mutations use the same
// product routes a scoped operator would use on a dedicated installation.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const tenant = 'tenant-a',
  workspace = 'workspace-a';
const random = () => randomBytes(32).toString('hex');
const digest = (b) => createHash('sha256').update(b).digest('hex');
const pin = (file) => 'sha256:' + digest(readFileSync(file));
const adminPath = '/v1/admin/workloads/app';

function bindings(product, tmp, base, author, admin) {
  const dir = join(tmp, product + '-private');
  mkdirSync(dir, { mode: 0o700 });
  function file(name, value) {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    return path;
  }
  file('state.json', { Product: product, Tenant: tenant, Records: {}, Receipts: {} });
  file('operators.json', {
    product,
    tenant,
    operators: [{ actor: 'local-deploy', workspace, digest: digest(admin), all: true }],
  });
  const member = { actor: 'local-author', credential_sha256: digest(author) };
  if (product === 'kaa') {
    const members = file('members.json', {
      version: 1,
      tenants: [
        {
          tenant,
          workspaces: [
            {
              workspace,
              members: [{ ...member, actions: ['container.create', 'version.create'] }],
            },
          ],
        },
      ],
    });
    return {
      WORKLOAD_DIR: dir,
      TENANT: tenant,
      ADMISSION_ADAPTER: 'membership-document',
      ADMISSION_MEMBERSHIP: members,
      KMS_ADAPTER: 'software-certification',
      CERTIFICATION_MODE: 'software-kms-certification-only',
      KMS_KEY_FILE: file('kms.json', {
        version: 1,
        label: 'certification-only',
        active: 'key-1',
        keys: { 'key-1': random(), 'key-2': random() },
      }),
      FINGERPRINT_ADAPTER: 'keyring-file',
      FINGERPRINT_KEYRING_FILE: file('keyring.json', {
        version: 1,
        label: 'certification-only',
        active: 'stamp',
        keys: { stamp: random() },
      }),
      REWRAP_TARGET_KEY: 'key-2',
      REWRAP_POLICY_ID: 'local-policy',
      QUOTA_CONTAINERS: '10',
      QUOTA_VERSIONS: '10',
      MIN_RETENTION_SECONDS: '0',
    };
  }
  const validator = join(tmp, 'canonical-authoring.cjs');
  const projection = join(tmp, 'canonical-projection.cjs');
  const policy = join(base, 'cnosc/validator/policy-standard-root-v1.json');
  return {
    WORKLOAD_DIR: dir,
    MODE: 'dedicated',
    ADMISSION_MEMBERSHIP: file('members.json', {
      version: 1,
      mode: 'dedicated',
      tenant,
      members: [
        {
          ...member,
          workspaces: [workspace],
          actions: ['cnosc.repository.create', 'cnosc.root.import'],
        },
      ],
    }),
    VALIDATOR_NODE: process.execPath,
    VALIDATOR_NODE_VERSION: process.version,
    VALIDATOR_BUNDLE: validator,
    VALIDATOR_ARTIFACT_DIGEST: pin(validator),
    VALIDATOR_VERSION: JSON.parse(readFileSync(join(base, 'cnos/packages/cnos/package.json')))
      .version,
    VALIDATOR_POLICY: policy,
    VALIDATOR_POLICY_DIGEST: pin(policy),
    PROJECTION_BUNDLE: projection,
    PROJECTION_DIGEST: pin(projection),
  };
}

export async function bootstrap(product, tmp, base, launch, reference) {
  const author = random(),
    admin = product + '_admin_' + random();
  const origin = await launch(product, bindings(product, tmp, base, author, admin));
  const prefix = product === 'kaa' ? 'X-Kaa' : 'X-CNOSC';
  let generation;
  async function mutate(path, body, deploy = false, method = 'POST') {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + (deploy ? admin : author),
      [prefix + '-Tenant-Account']: tenant,
      [prefix + '-Workspace']: workspace,
      'Idempotency-Key': randomBytes(16).toString('hex'),
    };
    if (deploy) {
      if (generation) headers['If-Match'] = generation;
      else headers['If-None-Match'] = '*';
    }
    const res = await fetch(origin + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Error('bootstrap failed');
    if (deploy) generation = res.headers.get('etag');
    return res.json();
  }
  let selector, grants, expected;
  if (product === 'kaa') {
    await mutate('/v1/containers', { id: 'app-config', name: 'app-config', retention_seconds: 0 });
    const payload = random();
    expected = digest(payload);
    const { version } = await mutate('/v1/containers/app-config/versions', {
      expected_container_generation: 1,
      payload_base64: Buffer.from(payload).toString('base64'),
    });
    selector = 'kaa://v1/' + tenant + '/' + workspace + '/app-config/' + version;
    grants = [{ action: 'secret.access', level: 'version', container: 'app-config', version }];
  } else {
    const tree = JSON.parse(readFileSync(join(base, 'cnosc/conformance/tree.json')));
    tree.files = tree.files.filter((f) => !f.path.endsWith('.txt'));
    // Accept both generations of the sibling conformance fixture.
    let replaced = false;
    for (const f of tree.files) {
      if (f.path !== 'workspaces/base/secrets/local/app.yml') continue;
      const original = Buffer.from(f.data, 'base64').toString('utf8');
      const text = original
        .replace('kaa://v1/tenant-a/workspace-a/fixture/0123456789abcdef0123456789abcdef', reference)
        .replace('kaa://opaque-fixture/container/version-001', reference);
      replaced = original !== text;
      f.data = Buffer.from(text).toString('base64');
    }
    if (!replaced) throw Error('Unrecognized Kaa fixture');
    const command = (operation, tree) =>
      mutate('/v1/commands', {
        operation,
        repository: 'example',
        idempotency_key: randomBytes(16).toString('hex'),
        tree,
      });
    await command('create_repository');
    const { revision } = await command('import', tree);
    selector = 'cnos://v1/' + tenant + '/' + workspace + '/example@' + revision;
    grants = ['value.server.port', 'secret.app.token'].map((key) => ({
      action: 'cnosc.config.read',
      level: 'key',
      repository: 'example',
      revision,
      authoring_workspace: 'api',
      profile: 'prod',
      key,
    }));
  }
  await mutate(adminPath, { active: true, grants }, true, 'PUT');
  const issue = () => mutate(adminPath + '/credentials', {}, true);
  const revoke = (id) => mutate(adminPath + '/credentials/' + id + '/revoke', {}, true);
  const disable = () => mutate(adminPath, { active: false, grants: [] }, true, 'PUT');
  const first = await issue();
  return {
    selector,
    expected,
    issue,
    revoke,
    disable,
    first,
    binding: { tenant, workspace, origin, token: first.token },
  };
}
