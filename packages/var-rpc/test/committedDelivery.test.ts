import { describe, expect, it } from 'vitest';
import { createVarEngine, memoryStore, stageVarCommand, committedVarView, visitCommittedVarNotifications,
  type VarEvent, type StagedVarCommand } from '@kitsy/cnos-var-server';
import { materializeCommittedDelivery } from '../src/committedDelivery.js';
import { headMessage, noHeadMessage, initialMessages, scopeMatches } from '../src/delivery.js';
import type { WireSnapshotBatch } from '../src/proto.js';

const clock = (): string => '2026-09-22T00:00:00.000Z';

describe('B3 canonical committed delivery', () => {
  it('matches ordinary live notifications and initial reconstruction at every prefix', async () => {
    const store = memoryStore();
    const engine = createVarEngine(store, { clock });
    const events: VarEvent[] = [];
    const notifications: WireSnapshotBatch[] = [];
    engine.onCommit(({ scope, kind, head }) => notifications.push(kind === 'deactivated' || !head ? noHeadMessage(scope) : headMessage(head)));
    const run = async (command: StagedVarCommand): Promise<unknown> => {
      const before = events.length;
      notifications.length = 0;
      const staged = await stageVarCommand(events, command, { clock });
      events.push(...staged.events);
      let result: unknown;
      switch (command.operation) {
        case 'createRevision': result = await engine.createRevision(command.input); break;
        case 'activate': result = await engine.activate(command.input); break;
        case 'deactivate': result = await engine.deactivate(command.input); break;
        case 'rollback': result = await engine.rollback(command.input); break;
        default: throw new Error('unexpected fixture command');
      }
      expect(staged.result).toEqual(result);
      for (const scopes of [['policy'], ['policy.child'], ['policy.child', 'policy.sibling']]) {
        const live = await materializeCommittedDelivery({ mode: 'live', events, from: before, scopes });
        expect(live).toEqual(notifications.filter((n) => scopes.some((s) => scopeMatches(s, n.scope))));
        expect(await materializeCommittedDelivery({ mode: 'snapshot', events, scopes })).toEqual([...initialMessages(store, scopes)]);
      }
      return result;
    };
    const doc = { empty: '', null: null, unicode: 'こんにちは', long: 'x'.repeat(12000), n: 1.25, b: false, ref: 'secret.opaque' };
    const child = await run({ operation: 'createRevision', input: { scope: 'policy.child', document: doc } }) as { revision: string };
    await run({ operation: 'activate', input: { scope: 'policy.child', revision: child.revision, expectedGeneration: 0 } });
    expect((await materializeCommittedDelivery({ mode: 'snapshot', events, scopes: ['policy'] })).map((f) => f.scope)).toEqual(['policy.child']);
    const sibling = await run({ operation: 'createRevision', input: { scope: 'policy.sibling', document: false } }) as { revision: string };
    await run({ operation: 'activate', input: { scope: 'policy.sibling', revision: sibling.revision, expectedGeneration: 0 } });
    await run({ operation: 'deactivate', input: { scope: 'policy', expectedGeneration: 0 } });
    await run({ operation: 'activate', input: { scope: 'policy.child', revision: child.revision, expectedGeneration: 2 } });
    const snapshot = await materializeCommittedDelivery({ mode: 'snapshot', events, scopes: ['policy'] });
    expect(snapshot.map((f) => [f.scope, f.no_head, f.exact_scope])).toEqual([
      ['policy', true, true], ['policy.child', false, false], ['policy.sibling', true, true],
    ]);
    await run({ operation: 'rollback', input: { scope: 'policy.child', toRevision: child.revision, expectedGeneration: 3 } });
    expect(notifications).toHaveLength(1); // Ordinary live repeats are not reconstruction dedup.
    await run({ operation: 'createRevision', input: { scope: 'policy.child', document: doc } });
    expect(notifications).toHaveLength(0);
  });

  it('bounds groups and refuses invalid offsets without returning partial results', async () => {
    await expect(materializeCommittedDelivery({ mode: 'live', events: [], scopes: ['policy'], from: -1 })).rejects.toThrow();
    await expect(materializeCommittedDelivery({ mode: 'snapshot', events: [], scopes: [] })).rejects.toThrow();
    await expect(materializeCommittedDelivery({ mode: 'snapshot', events: [], scopes: Array(65).fill('policy') })).rejects.toThrow();
    const created = await stageVarCommand([], { operation: 'createRevision', input: { scope: 'policy.child', document: 'x'.repeat(1 << 20) } }, { clock });
    const revision = (created.result as { revision: string }).revision;
    const active = await stageVarCommand(created.events, { operation: 'activate', input: { scope: 'policy.child', revision, expectedGeneration: 0 } }, { clock });
    await expect(materializeCommittedDelivery({ mode: 'snapshot', scopes: ['policy'], events: [...created.events, ...active.events] })).rejects.toThrow('limits');
  });

  it('detaches read views and notifications and never creates a mutation path', async () => {
    const created = await stageVarCommand([], { operation: 'createRevision', input: { scope: 'policy.child', document: { a: 1 } } }, { clock });
    const active = await stageVarCommand(created.events, { operation: 'activate', input: { scope: 'policy.child', revision: (created.result as { revision: string }).revision, expectedGeneration: 0 } }, { clock });
    const events = [...created.events, ...active.events];
    const scopes = ['other'];
    const live = materializeCommittedDelivery({ mode: 'live', events, scopes, from: 0 });
    scopes[0] = 'policy';
    expect(await live).toEqual([]);
    const view = committedVarView(events);
    expect(view).not.toHaveProperty('append');
    view.head('policy.child')!.values['policy.child'] = false;
    expect(view.head('policy.child')!.values['policy.child']).toEqual({ a: 1 });
    await visitCommittedVarNotifications(events, 0, (n) => { if (n.head) n.head.values['policy.child'] = false; });
    expect(committedVarView(events).head('policy.child')).toEqual(view.head('policy.child'));
  });
});
