import { BaseVarStore } from './baseStore.js';
import type { ScopeHead, VarEvent, VarStore } from './types.js';

/** Canonical notification emitted after a committed activation or deactivation. */
export interface VarCommitNotification {
  scope: string;
  kind: 'activated' | 'deactivated';
  head: ScopeHead | undefined;
}

/** Shared by the ordinary engine and detached committed-history delivery. */
export function* committedNotifications(
  store: Pick<VarStore, 'head'>, event: VarEvent,
): Generator<VarCommitNotification> {
  if (event.kind !== 'activated' && event.kind !== 'deactivated') return;
  const scopes = event.kind === 'deactivated' ? [event.scope, ...(event.cascade ?? [])] : [event.scope];
  for (const scope of scopes) yield { scope, kind: event.kind, head: store.head(scope) };
}

class CommittedView extends BaseVarStore {
  readonly persistent = false;
  constructor(events: readonly VarEvent[]) {
    super();
    this.hydrate(structuredClone(events));
  }
  protected async persist(): Promise<void> {}
}

/** Detached canonical read view. Trusted complete history only; not an integrity validator. */
export function committedVarView(events: readonly VarEvent[]): Pick<VarStore, 'head' | 'status' | 'scopes'> {
  const store = new CommittedView(events);
  return {
    head: (scope) => structuredClone(store.head(scope)),
    status: (scope) => structuredClone(store.status(scope)),
    scopes: () => store.scopes(),
  };
}

/** Visit notifications at each exact committed prefix without rerunning commands. */
export async function visitCommittedVarNotifications(
  events: readonly VarEvent[], from: number, visit: (event: VarCommitNotification) => void,
): Promise<void> {
  if (!Number.isSafeInteger(from) || from < 0 || from > events.length) throw new RangeError('Invalid committed event boundary.');
  const detached = structuredClone(events);
  const store = new CommittedView(detached.slice(0, from));
  for (const event of detached.slice(from)) {
    await store.append(event);
    for (const notification of committedNotifications(store, event)) visit(structuredClone(notification));
  }
}
