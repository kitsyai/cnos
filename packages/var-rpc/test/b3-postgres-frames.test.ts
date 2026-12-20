import { readFileSync } from 'node:fs';
import * as grpc from '@grpc/grpc-js';
import { expect, it } from 'vitest';
import { VarManager } from '@kitsy/cnos-core';
import { createRpcVarProvider, varServiceDefinition } from '../src/index.js';
import type { WireSnapshotBatch, WireSubscribeRequest } from '../src/proto.js';

// Optional in ordinary CNOS tests; mandatory with real PG16 output for B3 acceptance.
it.skipIf(!process.env.CNOS_B3_FRAME_FIXTURE)('B3 PG16 frames converge through the unchanged Node runtime over authenticated loopback RPC', async () => {
  const fixture = JSON.parse(readFileSync(process.env.CNOS_B3_FRAME_FIXTURE!, 'utf8')) as { Live: string[]; Snapshot: string[] };
  const definition = varServiceDefinition();
  const decode = (b: string): WireSnapshotBatch => definition.Subscribe!.responseDeserialize(Buffer.from(b, 'base64')) as WireSnapshotBatch;
  const live = fixture.Live.map(decode); const snapshot = fixture.Snapshot.map(decode);
  expect(live).toHaveLength(4); expect(snapshot).toHaveLength(2);
  const server = new grpc.Server();
  let stream: grpc.ServerWritableStream<WireSubscribeRequest, WireSnapshotBatch> | undefined;
  let subscriptions = 0;
  let received = 0;
  server.addService(definition, {
    Pull: (_call: unknown, cb: grpc.sendUnaryData<WireSnapshotBatch>) => cb({ code: grpc.status.UNAVAILABLE, details: 'synthetic pull unavailable' }),
    Subscribe: (call: grpc.ServerWritableStream<WireSubscribeRequest, WireSnapshotBatch>) => {
      if (call.metadata.get('authorization')[0] !== 'Bearer synthetic-b3' || call.request.scopes.join(',') !== 'policy') {
        call.emit('error', { code: grpc.status.PERMISSION_DENIED }); return;
      }
      stream = call; subscriptions++;
      for (const frame of subscriptions === 1 ? live.slice(0, 1) : snapshot) call.write(frame);
    },
  });
  const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => e ? reject(e) : resolve(p)));
  const manager = new VarManager({
    varSources: { fixture: { transport: 'rpc', url: `127.0.0.1:${port}`, auth: { bearer: 'secret.synthetic' } } },
    vars: { policy: { source: 'fixture', mode: 'prefetch' } }, schema: { 'var.policy.child': {} }, documents: {},
    providerModules: [{ transport: 'rpc', create: (def, ctx) => { const provider = createRpcVarProvider(def, ctx); const subscribe = provider.subscribe!.bind(provider); provider.subscribe = (scopes, callback) => subscribe(scopes, event => { callback(event); received++; }); return provider; } }], resolveSecret: async () => 'synthetic-b3', warn: () => undefined,
  });
  manager.setOverlayReader(() => 'fallback');
  manager.setFallbackSnapshotReader(() => ({ value: 'fallback', source: 'static', freshness: 'fresh' }));
  const until = async (fn: () => boolean): Promise<void> => {
    const deadline = Date.now() + 10000;
    while (!fn() && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    expect(fn()).toBe(true);
  };
  const child = (): unknown => manager.readRuntimeVar('var.policy.child');
  try {
    await manager.start();
    await until(() => (child() as { enabled?: boolean })?.enabled === true);
    stream!.write(live[1]!); stream!.write(live[2]!);
    await until(() => child() === undefined);
    stream!.write(live[3]!);
    await until(() => (child() as { enabled?: boolean })?.enabled === true);
    stream!.emit('error', { code: grpc.status.UNAVAILABLE, details: 'synthetic reconnect' });
    await until(() => subscriptions >= 2 && received >= 6 && (child() as { enabled?: boolean })?.enabled === true);
    expect(child()).toEqual({ enabled: true, ref: 'opaque-kaa-provisional', empty: '', null: null, unicode: 'こんにちは' });
  } finally { await manager.close(); server.forceShutdown(); }
}, 30000);
