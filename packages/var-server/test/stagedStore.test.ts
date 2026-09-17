import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CnosVarBadRequestError,
  CnosVarConflictError,
  CnosVarNotFoundError,
  CnosVarValidationError,
  createVarEngine,
  fileStore,
  memoryStore,
  revisionHash,
  stageVarCommand,
  type StagedVarCommand,
  type VarEngine,
  type VarEvent,
} from '../src/index.js';

const roots: string[] = [];
const clock = (): string => '2026-09-17T00:00:00.000Z';
const options = {
  clock,
  documents: { flags: { fields: { enabled: { type: 'boolean' as const, required: true } }, additionalProperties: true } },
};
const scope = 'agentic.lanes.vinci';
const doc = { enabled: true, ref: 'secret.ops.opaque' };
const revision = revisionHash(doc);
const create: StagedVarCommand = {
  operation: 'createRevision',
  input: { scope, document: doc, schemaId: 'flags', schemaVersion: 'v1', actor: 'test', idempotencyKey: 'create' },
};
const activate: StagedVarCommand = {
  operation: 'activate', input: { scope, revision, expectedGeneration: 0, idempotencyKey: 'activate' },
};

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function execute(engine: VarEngine, command: StagedVarCommand): Promise<unknown> {
  switch (command.operation) {
    case 'createRevision': return engine.createRevision(command.input);
    case 'activate': return engine.activate(command.input);
    case 'deactivate': return engine.deactivate(command.input);
    case 'rollback': return engine.rollback(command.input);
    case 'head': return engine.head(command.scope);
    case 'status': return engine.status(command.scope);
    case 'history': return engine.history(command.scope);
    case 'replay': return engine.replay(command.scope, command.toGeneration);
    case 'scopes': return engine.scopes();
  }
}

async function baseline(): Promise<VarEvent[]> {
  const created = await stageVarCommand([], create, options);
  const activated = await stageVarCommand(created.events, activate, options);
  return [...created.events, ...activated.events];
}

describe('one-shot staged canonical var store', () => {
  it('matches exact memory and reopened file results/events through the mutation lifecycle', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cnos-staged-var-'));
    roots.push(root);
    const log = path.join(root, 'events.jsonl');
    const memory = memoryStore();
    const memoryEngine = createVarEngine(memory, options);
    const appended = vi.spyOn(memory, 'append');
    const second = { enabled: false, ref: 'secret.ops.other' };
    const commands: StagedVarCommand[] = [
      create, activate,
      create, // canonical retry returns created:false, not the original created:true
      { operation: 'createRevision', input: { ...create.input, idempotencyKey: 'same-document' } },
      { operation: 'createRevision', input: { scope, document: second, schemaId: 'flags' } },
      { operation: 'activate', input: { scope, revision: revisionHash(second), expectedGeneration: 1 } },
      activate, // old activation receipt, despite the current head having advanced
      { operation: 'rollback', input: { scope, toRevision: revision, expectedGeneration: 2 } },
      { operation: 'rollback', input: { scope, toGeneration: 2, expectedGeneration: 3 } },
      { operation: 'deactivate', input: { scope, expectedGeneration: 4, idempotencyKey: 'off' } },
      { operation: 'deactivate', input: { scope, expectedGeneration: 4, idempotencyKey: 'off' } },
      { operation: 'head', scope }, { operation: 'status', scope },
      { operation: 'history', scope }, { operation: 'scopes' },
      { operation: 'replay', scope, toGeneration: 1 },
      { operation: 'replay', scope, toGeneration: 5 },
    ];
    const events: VarEvent[] = [];
    for (const command of commands) {
      const before = structuredClone(events);
      const staged = await stageVarCommand(events, command, options);
      expect(events).toStrictEqual(before);
      expect(staged.operation).toBe(command.operation);
      appended.mockClear();
      if (command.operation !== 'replay') {
        expect(staged.result).toStrictEqual(await execute(memoryEngine, command));
        expect(staged.events).toStrictEqual(appended.mock.calls.map(([event]) => event));
      }
      const durable = createVarEngine(fileStore(log), options);
      expect(staged.result).toStrictEqual(await execute(durable, command));
      events.push(...staged.events);
      const persisted = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      expect(events).toStrictEqual(persisted);
      const reopened = createVarEngine(fileStore(log), options);
      expect((await stageVarCommand(events, { operation: 'status', scope })).result).toStrictEqual(reopened.status(scope));
    }
  });

  it('buffers one subtree event, reconstructs child history, and preserves W12 revival rules', async () => {
    const events = await baseline();
    const parent = 'agentic';
    const parentDoc = { 'agentic.lanes.vinci': doc };
    const commands: StagedVarCommand[] = [
      { operation: 'createRevision', input: { scope: parent, document: parentDoc } },
      { operation: 'activate', input: { scope: parent, revision: revisionHash(parentDoc), expectedGeneration: 0 } },
    ];
    const memory = memoryStore();
    for (const event of events) await memory.append(structuredClone(event));
    const engine = createVarEngine(memory, options);
    for (const command of commands) {
      const staged = await stageVarCommand(events, command, options);
      expect(staged.result).toStrictEqual(await execute(engine, command));
      events.push(...staged.events);
    }
    const command: StagedVarCommand = {
      operation: 'deactivate', input: { scope: parent, expectedGeneration: 1, actor: 'operator', reason: 'stop' },
    };
    const appended = vi.spyOn(memory, 'append');
    const staged = await stageVarCommand(events, command, options);
    expect(staged.result).toStrictEqual(await execute(engine, command));
    expect(staged.events).toStrictEqual(appended.mock.calls.map(([event]) => event));
    expect(staged.events).toHaveLength(1);
    expect(staged.events[0]?.cascade).toEqual([scope]);
    events.push(...staged.events);
    expect((await stageVarCommand(events, { operation: 'history', scope })).result).toStrictEqual(engine.history(scope));
    expect((await stageVarCommand(events, { operation: 'status', scope })).result).toMatchObject({ active: false, generation: 2 });
    const reviveParent: StagedVarCommand = {
      operation: 'activate', input: { scope: parent, revision: revisionHash(parentDoc), expectedGeneration: 2 },
    };
    events.push(...(await stageVarCommand(events, reviveParent, options)).events);
    expect((await stageVarCommand(events, { operation: 'head', scope })).result).toBeUndefined();
    events.push(...(await stageVarCommand(events, {
      operation: 'activate', input: { scope, revision, expectedGeneration: 2 },
    }, options)).events);
    expect((await stageVarCommand(events, { operation: 'head', scope })).result).toMatchObject({ generation: 3, revision });
    expect((await stageVarCommand(events, { operation: 'replay', scope, toGeneration: 2 })).result).toBeUndefined();
    expect((await stageVarCommand(events, { operation: 'replay', scope, toGeneration: 1 })).result).toMatchObject({ revision });
    const root = await mkdtemp(path.join(os.tmpdir(), 'cnos-staged-var-'));
    roots.push(root);
    const log = path.join(root, 'cascade.jsonl');
    await writeFile(log, events.map((event) => JSON.stringify(event)).join('\n') + '\n');
    const reopened = createVarEngine(fileStore(log));
    for (const target of [parent, scope]) {
      expect((await stageVarCommand(events, { operation: 'history', scope: target })).result).toStrictEqual(reopened.history(target));
      expect((await stageVarCommand(events, { operation: 'replay', scope: target, toGeneration: 2 })).result).toStrictEqual(reopened.replay(target, 2));
    }
  });

  it.each([
    ['CAS conflict', { operation: 'activate', input: { scope, revision, expectedGeneration: 9 } }, CnosVarConflictError],
    ['missing revision', { operation: 'activate', input: { scope, revision: 'absent', expectedGeneration: 1 } }, CnosVarNotFoundError],
    ['missing rollback target', { operation: 'rollback', input: { scope, toGeneration: 99, expectedGeneration: 1 } }, CnosVarNotFoundError],
    ['schema rejection', { operation: 'createRevision', input: { scope, document: { enabled: 'no' }, schemaId: 'flags' } }, CnosVarValidationError],
    ['unknown schema', { operation: 'createRevision', input: { scope, document: doc, schemaId: 'absent' } }, CnosVarValidationError],
    ['group shape rejection', { operation: 'createRevision', input: { scope: 'agentic', document: { bad: true } } }, CnosVarValidationError],
  ] as const)('discards %s and preserves canonical error parity', async (_name, command, errorClass) => {
    const events = await baseline();
    const before = structuredClone(events);
    const memory = memoryStore();
    for (const event of events) await memory.append(structuredClone(event));
    const canonical = await execute(createVarEngine(memory, options), command).catch((error: unknown) => error);
    const failure = await stageVarCommand(events, command, options).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(errorClass);
    expect(failure).toEqual(canonical);
    expect(failure).not.toHaveProperty('events');
    expect(events).toStrictEqual(before);
    const history = await stageVarCommand(events, { operation: 'history', scope });
    expect(history.result).toStrictEqual(before.filter((event) => event.scope === scope));
    expect(history.events).toEqual([]);
    const retry = await stageVarCommand(events, { operation: 'deactivate', input: { scope, expectedGeneration: 1 } }, options);
    expect(retry.events).toHaveLength(1);
    expect(retry.result).toMatchObject({ generation: 2 });
  });

  it('discards unexpected execution failure and has no notification hook', async () => {
    const events = await baseline();
    const onBeforeAppend = vi.fn();
    const failure = new Error('synthetic clock failure');
    await expect(stageVarCommand(events, { operation: 'deactivate', input: { scope, expectedGeneration: 1 } }, {
      clock: () => { throw failure; }, ...{ onBeforeAppend },
    })).rejects.toBe(failure);
    expect(onBeforeAppend).not.toHaveBeenCalled();
    expect((await stageVarCommand(events, { operation: 'status', scope })).result).toMatchObject({ active: true, generation: 1 });
  });

  it('rejects unknown commands before touching the log', async () => {
    const hydrate = vi.fn(() => { throw new Error('must not hydrate'); });
    const events = new Proxy([] as VarEvent[], { get: hydrate });
    await expect(stageVarCommand(events, { operation: 'onCommit' } as unknown as StagedVarCommand)).rejects.toBeInstanceOf(CnosVarBadRequestError);
    expect(hydrate).not.toHaveBeenCalled();
  });

  it('detaches inputs before yielding and returns independently owned evidence', async () => {
    const command = structuredClone(create);
    const pending = stageVarCommand([], command, options);
    (command.input.document as { enabled: boolean }).enabled = false;
    const first = await pending;
    expect(first.events[0]?.document).toStrictEqual(doc);
    const events = structuredClone(first.events);
    const headPending = stageVarCommand(events, activate, options);
    (first.events[0]?.document as { enabled: boolean }).enabled = false;
    const head = await headPending;
    expect(head.result).toMatchObject({ revision });
    expect(events[0]?.document).toStrictEqual(doc);
    const read = await stageVarCommand(events, { operation: 'history', scope });
    if (read.operation !== 'history') throw new Error('wrong outcome');
    (read.result[0]?.document as { enabled: boolean }).enabled = false;
    expect(events[0]?.document).toStrictEqual(doc);
  });

  it('does not pretend independent stages provide durable CAS or strict idempotency', async () => {
    const events = await baseline();
    const command: StagedVarCommand = { operation: 'deactivate', input: { scope, expectedGeneration: 1 } };
    const [left, right] = await Promise.all([stageVarCommand(events, command, options), stageVarCommand(events, command, options)]);
    expect(left).toStrictEqual(right);
    const retry = await stageVarCommand(events, {
      operation: 'createRevision', input: { ...create.input, document: { changed: true } },
    }, options);
    expect(retry.events).toEqual([]);
    expect(retry.result).toMatchObject({ revision, generation: 0, created: false });
  });

  it.each(['', null, 0, false, '日本語', 'x'.repeat(8192), { missing: undefined, present: null }])(
    'preserves canonical value types and hashes for case %#', async (document) => {
      const command: StagedVarCommand = { operation: 'createRevision', input: { scope, document } };
      const memory = memoryStore();
      const append = vi.spyOn(memory, 'append');
      const canonical = await execute(createVarEngine(memory, options), command);
      const staged = await stageVarCommand([], command, options);
      expect(staged.result).toStrictEqual(canonical);
      expect(staged.events).toStrictEqual(append.mock.calls.map(([event]) => event));
    },
  );

  it('does not replace unavailable history with an empty authority', async () => {
    await expect(stageVarCommand(undefined as unknown as VarEvent[], create, options)).rejects.toThrow();
    const events = await baseline();
    const before = structuredClone(events);
    const pending = stageVarCommand(events, { operation: 'deactivate', input: { scope, expectedGeneration: 1 } }, options);
    events.length = 0;
    expect((await pending).events[0]?.previousRevision).toBe(revision);
    expect((await stageVarCommand(before, { operation: 'status', scope })).result).toMatchObject({ active: true });
  });
});
