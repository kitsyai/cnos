import { committedVarView, visitCommittedVarNotifications, type VarEvent } from '@kitsy/cnos-var-server';
import { headMessage, initialMessages, noHeadMessage, scopeMatches } from './delivery.js';
import type { WireSnapshotBatch } from './proto.js';

/** Private-host materialization request. History integrity/admission belong to the host. */
export interface CommittedDeliveryRequest {
  events: readonly VarEvent[];
  scopes: readonly string[];
  mode: 'snapshot' | 'live';
  /** Event offset in the complete prefix; required for live delivery. */
  from?: number;
}

/**
 * Canonical frames from committed history, never speculative commands. No IO or listeners.
 * Finite limits apply before returning any group. This is not a hostile-code sandbox.
 */
export async function materializeCommittedDelivery(request: CommittedDeliveryRequest): Promise<WireSnapshotBatch[]> {
  if (!['snapshot', 'live'].includes(request.mode) || request.scopes.length === 0 || request.scopes.length > 64 ||
      request.scopes.some((s) => !s || s.length > 256) || request.events.length > 10000) {
    throw new RangeError('Invalid committed delivery request.');
  }
  const scopes = [...request.scopes];
  const frames: WireSnapshotBatch[] = [];
  let bytes = 0;
  const accept = (frame: WireSnapshotBatch): void => {
    // Bound the private JSON/base64 envelope as well as the canonical value bytes.
    bytes += Buffer.byteLength(JSON.stringify({ ...frame, values_json: frame.values_json.toString('base64') }));
    if (frames.length >= 1024 || bytes > 1 << 20) throw new RangeError('Committed delivery group exceeds limits.');
    frames.push(frame);
  };
  if (request.mode === 'snapshot') {
    for (const frame of initialMessages(committedVarView(request.events), scopes)) accept(frame);
  } else {
    await visitCommittedVarNotifications(request.events, request.from ?? -1, ({ scope, kind, head }) => {
      if (scopes.some((s) => scopeMatches(s, scope))) {
        accept(kind === 'deactivated' || !head ? noHeadMessage(scope) : headMessage(head));
      }
    });
  }
  return frames;
}
