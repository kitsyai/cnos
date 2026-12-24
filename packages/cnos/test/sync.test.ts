import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { createConfigClient, parseSnapshot } from '../src/hosted/index.js';

const revision = 'sha256:' + 'a'.repeat(64);
const config = {
  repository: 'shop',
  authoring_workspace: 'api',
  profile: 'prod',
  keys: ['value.port', 'value.empty'],
};
const opts = { workload_id: 'app', environment: 'blue', keys: ['fast'], config };
const flags = [{ key: 'fast', enabled: false, generation: 2 }];
const delivery = {
  workload_id: 'app',
  environment: 'blue',
  flags,
  generation: 3,
  config: {
    repository: 'shop',
    authoring_workspace: 'api',
    profile: 'prod',
    revision,
    channel_generation: 4,
    values: { 'value.port': 9443, 'value.empty': null },
  },
};
const receipt = 'f'.repeat(32);
const close: Array<() => void> = [];
afterEach(() => {
  for (const f of close.splice(0)) f();
});
async function fixture(handler: RequestListener, token = () => 'cnosc_w1_fixture') {
  const s = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    handler(req, res);
  });
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  close.push(() => {
    s.closeAllConnections();
    s.close();
  });
  const a = s.address();
  if (!a || typeof a === 'string') throw Error();
  return createConfigClient({
    tenant: 'acme',
    workspace: 'platform',
    origin: 'http://127.0.0.1:' + a.port,
    allowLoopbackHTTP: true,
    token,
  });
}

describe('CNOSC flag and channel sync', () => {
  it('accepts flags-only and config-only native snapshots', () => {
    const base = {
      tenant_account: 'acme',
      workspace: 'platform',
      expires_at: new Date(Date.now() + 30000).toISOString(),
    };
    const parse = (raw: unknown, o: Parameters<typeof parseSnapshot>[3]) =>
      parseSnapshot(Buffer.from(JSON.stringify(raw)), 'acme', 'platform', o);
    const simple = { workload_id: 'app', environment: 'blue', keys: ['fast'] };
    expect(
      parse(
        {
          ...base,
          format: 'cnosc/flags/v1',
          workload_id: 'app',
          environment: 'blue',
          generation: 1,
          flags,
        },
        simple,
      ).flags,
    ).toEqual(flags);
    expect(
      parse({ ...base, format: 'cnosc/sync/v1', ...delivery, flags: [] }, { ...opts, keys: [] })
        .config,
    ).toEqual(delivery.config);
  });
  it('rejects a loop during a manual sync and clears on cancellation', async () => {
    const c = createConfigClient({
      origin: 'https://example.invalid',
      tenant: 'acme',
      workspace: 'platform',
      token: () => new Promise<string>(() => {}),
    });
    const a = c.createAgent(opts);
    const ac = new AbortController();
    const manual = a.sync(ac.signal);
    await expect(a.run(ac.signal)).rejects.toThrow('conflict');
    ac.abort();
    await expect(manual).rejects.toThrow('cancelled');
    expect(() => a.current()).toThrow('unavailable');
  });
  it('evaluates, validates, acknowledges and clears failed or stopped cycles', async () => {
    let error = 0,
      acks = 0;
    const c = await fixture((req, res) => {
      expect(req.headers['x-cnosc-workspace']).toBe('platform');
      expect(req.headers.authorization).toBe('Bearer cnosc_w1_fixture');
      if (error === 403) {
        res.writeHead(403).end();
        return;
      }
      if (req.url === '/v1/flags/evaluate') res.end(JSON.stringify(flags));
      else if (req.url === '/v1/agents/pull')
        res.end(
          JSON.stringify({
            ...delivery,
            receipt,
            ...(error === 1 ? { flags: [{ key: 'fast', generation: 2 }] } : {}),
          }),
        );
      else if (req.url === '/v1/agents/ack') {
        acks++;
        if (error === 409) res.writeHead(409).end('{"error":"conflict"}');
        else res.end('{"acknowledged":true}');
      } else res.writeHead(500).end();
    });
    expect(await c.flag('blue', 'fast')).toBe(false);
    expect(await c.evaluateFlags('blue', ['fast'])).toEqual(flags);
    await expect(c.evaluateFlags('blue', ['fast', 'fast'])).rejects.toThrow('invalid_request');
    const input = structuredClone(opts);
    const a = c.createAgent(input);
    input.config.keys[0] = 'secret.password';
    expect(() => c.createAgent(input)).toThrow('invalid_request');
    const result = await a.sync();
    expect(result).toMatchObject(delivery);
    result.config!.values['value.port'] = false;
    expect(a.current().config!.values['value.port']).toBe(9443);
    error = 1;
    await expect(a.sync()).rejects.toThrow('integrity_failure');
    expect(acks).toBe(1);
    expect(() => a.current()).toThrow('unavailable');
    error = 409;
    await expect(a.sync()).rejects.toThrow('conflict');
    error = 0;
    const controller = new AbortController();
    const conflicts: Promise<unknown>[] = [];
    await a.run(controller.signal, (err) => {
      conflicts.push(
        expect(a.sync()).rejects.toThrow('conflict'),
        expect(a.run(controller.signal)).rejects.toThrow('conflict'),
      );
      controller.abort();
      expect(err).toBeUndefined();
    });
    expect(() => a.current()).toThrow('unavailable');
    await Promise.all(conflicts);
    error = 403;
    await expect(a.sync()).rejects.toThrow('denied');
  });
  it('cancels one waiter without cancelling a shared session renewal', async () => {
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((r) => {
      started = r;
    });
    let calls = 0,
      reads = 0;
    const c = await fixture(
      (req, res) => {
        if (req.url === '/v1/workload/token') {
          calls++;
          release = () =>
            res.end(
              JSON.stringify({ token: 'cnosc_w1_617070.' + 'c'.repeat(64), expires_in: 900 }),
            );
          started();
        } else {
          reads++;
          res.end(JSON.stringify(flags));
        }
      },
      () => 'cnosc_r1_617070.' + 'a'.repeat(64),
    );
    const ac = new AbortController();
    const first = c.flag('blue', 'fast', ac.signal);
    await pending;
    const second = c.flag('blue', 'fast');
    ac.abort();
    await expect(first).rejects.toThrow('cancelled');
    release();
    expect(await second).toBe(false);
    expect([calls, reads]).toEqual([1, 1]);
  });
  it('exchanges and renews a rotated deployment credential only at the scoped token endpoint', async () => {
    let suffix = 'a',
      calls = 0;
    const c = await fixture(
      (req, res) => {
        if (req.url === '/v1/workload/token') {
          expect(req.headers.authorization).toBe('Bearer cnosc_r1_617070.' + suffix.repeat(64));
          calls++;
          res.end(
            JSON.stringify({ token: 'cnosc_w1_617070.' + suffix.repeat(64), expires_in: 900 }),
          );
        } else {
          expect(req.headers.authorization).toBe('Bearer cnosc_w1_617070.' + suffix.repeat(64));
          res.end(JSON.stringify(flags));
        }
      },
      () => 'cnosc_r1_617070.' + suffix.repeat(64),
    );
    await Promise.all([c.flag('blue', 'fast'), c.flag('blue', 'fast')]);
    expect(calls).toBe(1);
    suffix = 'b';
    await c.flag('blue', 'fast');
    expect(calls).toBe(2);
  });
  it('checks exact file scope, values, field shapes and lifetime', () => {
    const raw = JSON.stringify({
      format: 'cnosc/sync/v1',
      tenant_account: 'acme',
      workspace: 'platform',
      expires_at: new Date(Date.now() + 30000).toISOString(),
      ...delivery,
    });
    const parse = (r: string) => parseSnapshot(Buffer.from(r), 'acme', 'platform', opts);
    expect(parse(raw)).toMatchObject(delivery);
    for (const [from, to] of [
      ['blue', 'red'],
      ['platform', 'other'],
      ['value.port', 'secret.db'],
      ['9443', '1.5'],
      ['9443', '2,"value.port":3'],
      ['false', 'null'],
      ['shop', 'other'],
    ] as const)
      expect(() => parse(raw.replace(from, to))).toThrow();
    expect(() =>
      parse(raw.replace(/"expires_at":"[^"]+"/, '"expires_at":"2020-01-01T00:00:00Z"')),
    ).toThrow('unavailable');
  });
});
