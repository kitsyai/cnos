// Installs the packed public Node packages into a clean directory and loads
// each one the way a consumer does. Unit tests run against src/, so a bundle
// that only breaks once built and installed (for example a CommonJS dependency
// inlined into an ES module) is invisible to them. Run after `pnpm publish:check`.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const artifacts = resolve('.artifacts');
// Only this release's tarballs: older ones left in .artifacts would be installed
// alongside and make npm resolve two versions of the same package.
const version = JSON.parse(readFileSync(resolve('packages/cnos/package.json'), 'utf8')).version;
const tarballs = readdirSync(artifacts)
  .filter((name) => name.endsWith(`-${version}.tgz`))
  .map((name) => join(artifacts, name));
if (tarballs.length === 0) {
  throw new Error('no tarballs in .artifacts — run `pnpm publish:check` first');
}

const dir = mkdtempSync(join(tmpdir(), 'cnos-smoke-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (file, args) => execFileSync(file, args, { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32' }).toString();

try {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'cnos-smoke', private: true, type: 'module' }));
  run(npm, ['install', '--no-audit', '--no-fund', ...tarballs]);

  const installed = Object.keys(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies);
  const failures = [];
  for (const name of installed) {
    const pkg = JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8'));
    const root = pkg.exports?.['.'];
    if (!root) continue; // content-only packages (docs, ui assets) have no entry to load
    if (pkg.bin) continue; // an executable's entry runs the program; it is exercised below
    for (const [kind, source] of [['import', `await import(${JSON.stringify(name)})`], ['require', `(await import('node:module')).createRequire(import.meta.url)(${JSON.stringify(name)})`]]) {
      if (typeof root === 'object' && !root[kind]) continue;
      if (typeof root === 'string' && kind === 'require') continue;
      const probe = join(dir, `probe-${kind}.mjs`);
      writeFileSync(probe, `${source};\n`);
      try {
        run(process.execPath, [probe]);
      } catch {
        failures.push(`${name} (${kind})`);
      }
    }
  }

  // Exercise public subpaths and named exports through the installed package
  // maps. Source aliases and root-only imports cannot catch a missing export.
  const contracts = join(dir, 'contracts.mjs');
  writeFileSync(contracts, `
    import { createRequire } from 'node:module';
    import assert from 'node:assert/strict';
    const require = createRequire(import.meta.url);
    for (const [name, keys] of Object.entries({
      '@kitsy/cnos/hosted': ['createConfigClient', 'createKaaVault', 'createHostedCnos', 'parseSnapshot'],
      '@kitsy/cnos/authoring': ['validateAuthoring'],
      '@kitsy/cnos-var-server': ['stageVarCommand', 'committedVarView'],
      '@kitsy/cnos-var-rpc': ['materializeCommittedDelivery', 'varServiceDefinition'],
    })) {
      for (const api of [await import(name), require(name)]) {
        for (const key of keys) assert.equal(typeof api[key], 'function', name + '.' + key);
        if (name === '@kitsy/cnos/hosted') {
          const client = api.createConfigClient({
            origin: 'https://cnosc.example.com', tenant: 'acme', workspace: 'platform',
            token: () => { throw Error('unexpected credential lookup during setup'); },
          });
          for (const key of ['flag', 'evaluateFlags', 'createAgent']) {
            assert.equal(typeof client[key], 'function', 'config client.' + key);
          }
          const agent = client.createAgent({
            workload_id: 'storefront', environment: 'blue', keys: ['checkout.fast'],
            config: { repository: 'shop', authoring_workspace: 'api', profile: 'prod', keys: ['value.server.port'] },
          });
          for (const key of ['sync', 'current', 'run']) {
            assert.equal(typeof agent[key], 'function', 'sync agent.' + key);
          }
        }
      }
    }
  `);
  run(process.execPath, [contracts]);

  let version = '';
  try {
    version = run(process.execPath, [join(dir, 'node_modules', '@kitsy', 'cnos-cli', 'dist', 'index.js'), '--version']).trim();
  } catch {
    // reported below
  }
  if (!version) failures.push('cnos --version did not run');
  if (failures.length > 0) {
    throw new Error(`packed packages failed to load:\n  ${failures.join('\n  ')}`);
  }
  console.log(`smoke ok: ${installed.length} packages installed, cnos ${version}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
