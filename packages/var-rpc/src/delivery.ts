import type { ScopeHead, VarStore } from '@kitsy/cnos-var-server';
import type { WireSnapshotBatch } from './proto.js';

const EMPTY_VALUES = Buffer.alloc(0);

/** Canonical head batch — the SAME `{generation, revision, schemaId?, effectiveAt, values}` the http route serves. */
export function headMessage(head: ScopeHead): WireSnapshotBatch {
  return {
    scope: head.scope,
    generation: String(head.generation),
    revision: head.revision,
    schema_id: head.schemaId ?? '',
    effective_at: head.effectiveAt,
    values_json: Buffer.from(JSON.stringify(head.values), 'utf8'),
    not_modified: false,
    no_head: false,
    exact_scope: false,
  };
}

export function notModifiedMessage(scope: string, head: ScopeHead): WireSnapshotBatch {
  return {
    scope,
    generation: String(head.generation),
    revision: head.revision,
    schema_id: '',
    effective_at: '',
    values_json: EMPTY_VALUES,
    not_modified: true,
    no_head: false,
    exact_scope: false,
  };
}

/**
 * A `no_head` deactivation for `scope`. Safe-polarity `exactScope` distinguishes the two W12
 * operations: false/omitted is a cascading live/pull deactivation; true is an exact-scope
 * reconstruction no-head.
 */
export function noHeadMessage(scope: string, exactScope = false): WireSnapshotBatch {
  return {
    scope,
    generation: '0',
    revision: '',
    schema_id: '',
    effective_at: '',
    values_json: EMPTY_VALUES,
    not_modified: false,
    no_head: true,
    exact_scope: exactScope,
  };
}

/** Whether an activation/deactivation on `committedScope` matches a subscribed scope string. */
export function scopeMatches(subscribed: string, committedScope: string): boolean {
  return committedScope === subscribed || committedScope.startsWith(`${subscribed}.`);
}


/** Shared ordinary/reconstructed initial state, with exact-scope tombstones. */
export function* initialMessages(store: Pick<VarStore, 'scopes' | 'head' | 'status'>, scopes: readonly string[]): Generator<WireSnapshotBatch> {
  const initialScopes = new Set<string>();
  const knownScopes = store.scopes();

  for (const requested of scopes) {
    const matching = knownScopes.filter((known) => scopeMatches(requested, known));
    const activeDescendants = matching.filter(
      (known) => known !== requested && store.head(known) !== undefined,
    );
    const requestedHead = store.head(requested);
    const requestedStatus = store.status(requested);

    // A never-authored parent (generation 0) with active children is not a deactivation: it
    // gets NO synthetic no_head. An EXPLICIT parent tombstone (generation > 0) DOES get one,
    // but — unlike the old code — its descendants are STILL enumerated below, and every
    // reconstruction no_head is EXACT-scope (exact_scope=true). That is the W12 crux: an
    // explicit tombstone no longer masks a later child; the tombstone is reconstructed first
    // and the surviving/newer child head is delivered after it, without a transient cascade
    // ever clearing a child the reconstruction is about to restore.
    if (requestedHead || requestedStatus.generation > 0 || activeDescendants.length === 0) {
      initialScopes.add(requested);
    }

    for (const known of matching) {
      initialScopes.add(known);
    }
  }

  // Tombstone-first, then surviving/newer child heads: order by depth so a parent no_head is
  // written before any descendant head. Since every reconstruction no_head is exact-scope,
  // this ordering never clears a descendant — it only guarantees the documented sequence.
  const orderedInitialScopes = Array.from(initialScopes).sort((left, right) => {
    const depth = left.split('.').length - right.split('.').length;
    return depth !== 0 ? depth : left.localeCompare(right);
  });

  for (const scope of orderedInitialScopes) {
    const head = store.head(scope);
    // EXACT-scope no_head (exact_scope=true) for reconstruction: the server has already
    // enumerated per-scope state, so each no_head applies to its own scope only.
    const msg = head ? headMessage(head) : noHeadMessage(scope, true);

    yield msg;
  }
}
