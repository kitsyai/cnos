import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { bootstrap } from './seed.mjs';

process.umask(0o077);
const [tmp, pg, mode] = process.argv.slice(2);
if (!/^\/tmp\/cnos-local\.[a-zA-Z0-9]{8}$/.test(tmp))
  throw Error('Expected private build directory');
const base = fileURLToPath(new URL('../../../', import.meta.url));
const bindingFile = join(tmp, 'workload.json');
const app = join(base, 'cnos/packages/cnos/examples/hosted.mjs');
const scoped = { PATH: process.env.PATH, HOME: tmp, LANG: 'C' };
const children = [];
let stop,
  stopping = false,
  phase = 'startup';
const stopped = new Promise((resolve) => {
  stop = resolve;
});
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'])
  process.on(sig, () => {
    stopping = true;
    stop();
  });

function start(path, args, cwd, env, db = false) {
  const child = spawn(path, args, {
    env,
    cwd,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore', db ? 'pipe' : 'ignore'],
  });
  const done = new Promise((resolve) => {
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
  });
  child.stdin.on('error', () => {});
  children.push({ child, done, db });
  done.then(() => {
    if (!stopping) {
      process.exitCode = 1;
      console.error('A local service stopped unexpectedly.');
      stop();
    }
  });
  return child;
}
async function launch(product, bindings) {
  if (stopping) throw Error();
  const dir = join(base, product);
  const prefix = product.toUpperCase() + '_';
  const db = start(
    join(tmp, product + '-db'),
    ['-test.run', '^TestLocalDatabase$', '-test.timeout=0'],
    join(dir, product === 'kaa' ? 'internal/postgres' : 'postgres'),
    { ...scoped, [prefix + 'TEST_PG_BIN']: pg },
    true,
  );
  let line = '';
  for await (const part of db.stdio[3]) {
    line += part;
    if (line.includes('\n')) break;
  }
  const [dsn, schema] = JSON.parse(line);
  if (stopping) throw Error();
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = '127.0.0.1:' + probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const args = product === 'kaa' ? ['--listen', address] : [];
  if (product === 'cnosc') bindings.LISTEN = address;
  const env = { ...scoped };
  for (const [key, value] of Object.entries({
    ...bindings,
    DATABASE_URL: dsn,
    DATABASE_SCHEMA: schema,
  }))
    env[prefix + key] = value;
  const service = start(join(tmp, product), args, dir, env);
  const origin = 'http://' + address;
  for (let n = 0; n < 100 && !stopping && service.exitCode === null; n++) {
    try {
      const response = await fetch(origin + '/readyz', {
        signal: AbortSignal.timeout(3000),
        redirect: 'error',
      });
      if (response.ok && (await response.json()).status === 'ready') return origin;
    } catch {
      /* listener is starting */
    }
    await sleep(100);
  }
  throw Error();
}
async function sample() {
  const p = spawn(process.execPath, [app, bindingFile], {
    cwd: tmp,
    env: scoped,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const [code] = await once(p, 'exit');
  if (code !== 0) throw Error();
}

try {
  phase = 'Kaa database, serving and seed';
  const kaa = await bootstrap('kaa', tmp, base, launch);
  phase = 'CNOSC database, serving and publication';
  const config = await bootstrap('cnosc', tmp, base, launch, kaa.selector);
  const settings = { root: config.selector, config: config.binding, vault: kaa.binding };
  function save() {
    writeFileSync(bindingFile + '.next', JSON.stringify(settings), { mode: 0o600, flag: 'wx' });
    renameSync(bindingFile + '.next', bindingFile);
  }
  save();
  const rotate = async (overlap) => {
    const next = await Promise.all([config.issue(), kaa.issue()]);
    settings.config.token = next[0].token;
    settings.vault.token = next[1].token;
    save();
    if (overlap) await overlap();
    for (const [index, service] of [config, kaa].entries()) {
      await service.revoke(service.first.credential_id);
      service.first = next[index];
    }
  };
  phase = 'Node application read';
  await sample();
  if (mode === '--check') {
    phase = 'Node acceptance';
    const { verify } = await import('./verify.mjs');
    await verify(settings, kaa, config, rotate, sample);
  } else {
    console.log('CNOSC', config.binding.origin, 'Kaa', kaa.binding.origin);
    console.log('Private workload binding file', bindingFile);
    console.log('Run the example again with node packages/cnos/examples/hosted.mjs ' + bindingFile);
    console.log('Synthetic session. Press Ctrl+C to stop and clean up.');
    const timer = setInterval(
      () =>
        rotate().catch(() => {
          process.exitCode = 1;
          stop();
        }),
      45 * 60 * 1000,
    );
    await stopped;
    clearInterval(timer);
  }
} catch {
  if (!stopping) {
    console.error('Local startup or verification failed during ' + phase + '.');
    process.exitCode = 1;
  }
} finally {
  stopping = true;
  for (const { child, done, db } of children.reverse()) {
    if (db) child.stdin.end();
    else child.kill('SIGTERM');
    if ((await done) !== 0) process.exitCode = 1;
  }
  rmSync(tmp, { recursive: true, force: true });
  console.log('Local service processes stopped.');
}
