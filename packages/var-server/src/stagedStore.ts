import { BaseVarStore } from './baseStore.js';
import {
  createVarEngine,
  type ActivateInput,
  type ActivationResult,
  type CreateRevisionInput,
  type CreateRevisionResult,
  type DeactivateInput,
  type DeactivationResult,
  type RollbackInput,
  type VarEngineOptions,
} from './engine.js';
import { CnosVarBadRequestError } from './errors.js';
import { replayToGeneration } from './scopeState.js';
import type { ScopeHead, ScopeStatus, VarEvent } from './types.js';

/** Trusted schemas and optional clock only; no listeners or append callbacks. */
export type StageVarOptions = Pick<VarEngineOptions, 'documents' | 'clock'>;

/** One canonical command against a complete, ordered committed authority log. */
export type StagedVarCommand =
  | { operation: 'createRevision'; input: CreateRevisionInput }
  | { operation: 'activate'; input: ActivateInput }
  | { operation: 'deactivate'; input: DeactivateInput }
  | { operation: 'rollback'; input: RollbackInput }
  | { operation: 'head' | 'status' | 'history'; scope: string }
  | { operation: 'replay'; scope: string; toGeneration: number }
  | { operation: 'scopes' };

/** Detached speculative evidence. Returning this does NOT commit or deliver it. */
export type StagedVarOutcome = { events: readonly VarEvent[] } & (
  | { operation: 'createRevision'; result: CreateRevisionResult }
  | { operation: 'activate' | 'rollback'; result: ActivationResult }
  | { operation: 'deactivate'; result: DeactivationResult }
  | { operation: 'head' | 'replay'; result: ScopeHead | undefined }
  | { operation: 'status'; result: ScopeStatus }
  | { operation: 'history'; result: readonly VarEvent[] }
  | { operation: 'scopes'; result: string[] }
);

// Private: it cannot be passed to an ordinary server or acquire subscribers.
class StagedVarStore extends BaseVarStore {
  readonly persistent = false;
  private readonly pending: VarEvent[] = [];

  constructor(events: readonly VarEvent[]) {
    super();
    this.hydrate(events);
  }

  protected async persist(event: VarEvent): Promise<void> {
    this.pending.push(event);
  }

  // Replay the supplied committed history without claiming durable persistence.
  override replay(scope: string, toGeneration: number): ScopeHead | undefined {
    return replayToGeneration(this.history(scope), scope, toGeneration);
  }

  events(): readonly VarEvent[] {
    return this.pending;
  }

  discard(): void {
    this.pending.length = 0;
    this.states.clear();
  }
}

const operations = new Set([
  'createRevision', 'activate', 'deactivate', 'rollback', 'head', 'status',
  'history', 'replay', 'scopes',
]);

/**
 * Execute once using the existing engine and fold. Input must be trusted canonical
 * JSON data: this is neither admission nor a hostile-object/OS sandbox. The caller
 * supplies the complete authority log (including descendants), never a fallback
 * empty log on read failure. Inputs are detached before execution yields.
 *
 * Every thrown error discards ALL speculative events, including canonical rejection
 * events. Raw canonical errors may contain values: keep them off public wires/logs.
 * Durability, fencing, strict receipt replay and delivery belong to the future host.
 */
export async function stageVarCommand(
  committedEvents: readonly VarEvent[],
  command: StagedVarCommand,
  options: StageVarOptions = {},
): Promise<StagedVarOutcome> {
  if (!command || !operations.has(command.operation)) {
    throw new CnosVarBadRequestError('Unsupported staged var operation.');
  }

  const request = structuredClone(command);
  const documents = structuredClone(options.documents ?? {});
  const store = new StagedVarStore(structuredClone(committedEvents));
  const engine = createVarEngine(store, {
    documents,
    ...(options.clock ? { clock: options.clock } : {}),
  });

  try {
    let outcome: StagedVarOutcome;
    const events = store.events();
    switch (request.operation) {
      case 'createRevision':
        outcome = { operation: request.operation, result: await engine.createRevision(request.input), events };
        break;
      case 'activate':
        outcome = { operation: request.operation, result: await engine.activate(request.input), events };
        break;
      case 'deactivate':
        outcome = { operation: request.operation, result: await engine.deactivate(request.input), events };
        break;
      case 'rollback':
        outcome = { operation: request.operation, result: await engine.rollback(request.input), events };
        break;
      case 'head':
        outcome = { operation: request.operation, result: engine.head(request.scope), events };
        break;
      case 'status':
        outcome = { operation: request.operation, result: engine.status(request.scope), events };
        break;
      case 'history':
        outcome = { operation: request.operation, result: engine.history(request.scope), events };
        break;
      case 'replay':
        outcome = { operation: request.operation, result: engine.replay(request.scope, request.toGeneration), events };
        break;
      case 'scopes':
        outcome = { operation: request.operation, result: engine.scopes(), events };
        break;
    }
    return structuredClone(outcome);
  } finally {
    store.discard();
  }
}
