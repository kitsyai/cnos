import { readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONFIG,
  SECRET,
  createConfigClient,
  createKaaVault,
  createHostedCnos,
  newAccessID,
  parseKaaReference,
  pinnedSelection,
} from '../src/hosted/index.js';

const version = '0123456789abcdef0123456789abcdef';
const revision = 'sha256:' + version + version;
const root = 'cnos://v1/acme/team/example@' + revision;
const ref = 'kaa://v1/acme/team/db.prod/' + version;
const secret = { provider: 'kaa', vault: 'db', ref } as const;
const request = {
  contract: SECRET,
  tenant_account: 'acme',
  workspace: 'team',
  access_id: version,
  secret,
} as const;
const keys = ['value.port', 'secret.token'];
const selection = pinnedSelection(root, 'api', 'prod', keys);
const result = {
  contract: CONFIG,
  revision,
  values: { 'value.port': null },
  secret_refs: { 'secret.token': secret },
};
const close: Array<() => void> = [];
afterEach(() => {
  for (const fn of close.splice(0)) fn();
});
async function serve(handler: RequestListener) {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  close.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  return 'http://127.0.0.1:' + address.port;
}
function bind(origin: string, product = 'kaa') {
  return {
    origin,
    tenant: 'acme',
    workspace: 'team',
    allowLoopbackHTTP: true,
    token: () => product + '_w1_fixture',
  };
}

describe('Node hosted selections', () => {
  it('matches the shared Go grammar vectors without URL normalization', () => {
    const vectors = JSON.parse(
      readFileSync(
        new URL('../../go/hosted/testdata/secret-reference-v1.json', import.meta.url),
        'utf8',
      ),
    );
    for (const v of vectors.valid)
      expect(parseKaaReference(v.ref)).toEqual({
        tenant: v.tenant_account,
        workspace: v.workspace,
        container: v.container,
        version: v.version,
      });
    for (const invalid of vectors.invalid)
      expect(() => parseKaaReference(invalid)).toThrow('invalid_request');
    for (const bad of [
      root + '\n',
      root + '?url=elsewhere',
      root.replace(revision, 'latest'),
      root.replace('team', 'ROOT'),
    ]) {
      expect(() => pinnedSelection(bad, 'api', 'prod', keys)).toThrow('invalid_request');
    }
  });
  it('requires trusted origins and scope before dispatch', async () => {
    for (const origin of [
      'http://localhost',
      'http://example.org',
      'https://user@host',
      'https://example.org/path',
      'https://example.org?key=x',
    ]) {
      expect(() => createKaaVault('db', bind(origin))).toThrow();
    }
    let calls = 0;
    const origin = await serve((_, res) => {
      calls++;
      res.end();
    });
    expect(() => createKaaVault('db', { ...bind(origin), allowLoopbackHTTP: false })).toThrow(
      'denied',
    );
    const vault = createKaaVault('db', bind(origin));
    for (const d of [
      { ...secret, vault: 'other' },
      { ...secret, ref: ref.replace('acme', 'other') },
    ]) {
      await expect(vault.readSecret({ ...request, secret: d })).rejects.toThrow('denied');
    }
    await expect(createConfigClient(bind(origin)).readConfig(selection)).rejects.toThrow('denied');
    await expect(vault.readSecret(request, AbortSignal.abort())).rejects.toThrow('cancelled');
    await expect(
      createKaaVault('db', {
        ...bind(origin),
        token: () => {
          throw Error('private');
        },
      }).readSecret(request),
    ).rejects.toThrow('unavailable');
    expect(calls).toBe(0);
  });
  it('accepts exactly the selected keys and preserves present null', async () => {
    const good = JSON.stringify(result);
    let response = good;
    const client = createConfigClient(
      bind(
        await serve((req, res) => {
          expect(req.url).toBe('/v1/config/read');
          expect(req.headers['x-cnosc-workspace']).toBe('team');
          res.end(response);
        }),
        'cnosc',
      ),
    );
    expect(await client.readConfig(selection)).toEqual(result);
    expect(
      JSON.parse((await client.readJSON(Buffer.from(JSON.stringify(selection)))).toString()),
    ).toEqual(result);
    for (const bad of [
      good + '{}',
      good.replace(revision, 'wrong'),
      good.replace('value.port', 'value.other'),
      good.replace('null', 'null,"value.\\u0070ort":true'),
      good.replace('null', 'null,"value.hidden":true'),
      good.replace('null', '"\\ud800"'),
      good.replace('null', '9007199254740993'),
      good.replace('null', '1.5'),
      good.replace('null', '{"nested":true}'),
      good.replace('"provider"', '"auth":{},"provider"'),
      good.replace('db.prod', 'db%2Eprod'),
      good + ' '.repeat(1 << 20),
    ]) {
      response = bad;
      await expect(client.readConfig(selection)).rejects.toThrow('integrity_failure');
    }
  });
  it('rejects malformed raw requests before dispatch', async () => {
    let calls = 0;
    const vault = createKaaVault(
      'db',
      bind(
        await serve((_, res) => {
          calls++;
          res.end();
        }),
      ),
    );
    const raw = JSON.stringify(request);
    for (const bad of [
      raw + '{}',
      raw.replace('v1', 'v2'),
      raw.replace('"ref"', '"ref":"x","ref"'),
      raw.replace('"ref"', '"url":"other","ref"'),
      raw + ' '.repeat(16384),
    ]) {
      const failure = await vault.readJSON(Buffer.from(bad));
      expect(JSON.parse(failure.toString())).toEqual({
        contract: SECRET,
        error: 'invalid_request',
      });
    }
    expect(calls).toBe(0);
  });
  it('does not retry redirects, truncated replies, disconnects or cancellations', async () => {
    let calls = 0;
    const controller = new AbortController();
    const vault = createKaaVault(
      'db',
      bind(
        await serve((req, res) => {
          calls++;
          expect(req.method).toBe('POST');
          expect(req.url).toBe('/v1/containers/db.prod/versions/' + version + '/access');
          expect(req.headers['idempotency-key']).toBe(version);
          expect(req.headers['content-length']).toBe('0');
          if (calls === 1) {
            res.writeHead(307, { Location: '/other' });
            res.end();
          } else if (calls === 2) {
            res.writeHead(200, { 'Content-Length': 500 });
            res.end('{}');
          } else if (calls === 3) req.socket.destroy();
          else controller.abort();
        }),
      ),
    );
    for (let i = 0; i < 4; i++)
      await expect(vault.readSecret(request, controller.signal)).rejects.toThrow(
        'external_effect_uncertain',
      );
    expect(calls).toBe(4);
  });
  it('accepts binary data only through the bytes contract and checks all error shapes', async () => {
    let status = 200;
    let body = '{"payload_base64":"/w=="}';
    const vault = createKaaVault(
      'db',
      bind(
        await serve((_, res) => {
          res.statusCode = status;
          res.end(body);
        }),
      ),
    );
    expect(await vault.readSecret(request)).toEqual(Buffer.from([255]));
    await expect(vault.readText(request)).rejects.toThrow('unsupported');
    for (const encoded of ['', 'Zg', 'Zh==', 'Zg==\n', Buffer.alloc(65537).toString('base64')]) {
      body = JSON.stringify({ payload_base64: encoded });
      await expect(vault.readSecret(request)).rejects.toThrow('integrity_failure');
    }
    for (const [s, code] of [
      [403, 'denied'],
      [404, 'not_found'],
      [409, 'conflict'],
      [409, 'idempotency_conflict'],
      [429, 'quota_exceeded'],
      [503, 'unavailable'],
    ] as const) {
      status = s;
      body = JSON.stringify({ error: code });
      await expect(vault.readSecret(request)).rejects.toThrow(code);
    }
    body = '{"error":"private"}';
    await expect(vault.readSecret(request)).rejects.toThrow('external_effect_uncertain');
  });
  it('preflights without hydration and never caches a live read or serializes bindings', async () => {
    let allowed = true;
    let accesses = 0;
    const ids = new Set<string>();
    const origin = await serve((req, res) => {
      if (!allowed) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (req.url === '/v1/config/read') {
        res.end(JSON.stringify({ ...result, values: {} }));
        return;
      }
      accesses++;
      ids.add(String(req.headers['idempotency-key']));
      res.end('{"payload_base64":"Zml4dHVyZQ=="}');
    });
    const config = createConfigClient(bind(origin, 'cnosc'));
    const vault = createKaaVault('db', bind(origin));
    const controller = new AbortController();
    const pending = await createHostedCnos({
      root,
      workspace: 'api',
      profile: 'prod',
      keys: ['secret.token'],
      config,
      vaults: { db: vault },
      onAccess: () => {
        controller.abort();
        return new Promise<void>(() => {});
      },
    });
    await expect(pending.secret('token', controller.signal)).rejects.toThrow('cancelled');
    expect(accesses).toBe(0);
    const rt = await createHostedCnos({
      root,
      workspace: 'api',
      profile: 'prod',
      keys: ['secret.token'],
      config,
      vaults: { db: vault },
    });
    expect(JSON.stringify(rt)).toBe('{}');
    expect(accesses).toBe(0);
    await expect(rt.value('port')).rejects.toThrow('denied');
    expect(await Promise.all([rt.require('secret.token'), rt.secret('token')])).toEqual([
      'fixture',
      'fixture',
    ]);
    expect(ids.size).toBe(2);
    expect(newAccessID()).toMatch(/^[a-f0-9]{32}$/);
    allowed = false;
    await expect(rt.secret('token')).rejects.toThrow('denied');
    expect(accesses).toBe(2);
  });
});
