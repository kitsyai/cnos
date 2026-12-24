import { setTimeout as delay } from 'node:timers/promises';
import { decode, snapshot } from './json.js';
import { check, exact, HostedError, id, name, opaque, record, type Scalar } from './protocol.js';
import type { endpoint } from './transport.js';

/** Decision for one flag in the authenticated workload's cohort. */
export interface FlagDecision {
  key: string;
  enabled: boolean;
  generation: number;
}
/** Explicit value-only selection following channels/<environment>. */
export interface ChannelSelection {
  repository: string;
  authoring_workspace: string;
  profile: string;
  keys: readonly string[];
}
/** One workload and environment. Supply an empty keys array for config alone. */
export interface AgentOptions {
  workload_id: string;
  environment: string;
  keys: readonly string[];
  config?: ChannelSelection;
}
/** Values from one validated channel revision. */
export interface ChannelSnapshot {
  repository: string;
  authoring_workspace: string;
  profile: string;
  revision: string;
  channel_generation: number;
  values: Record<string, Scalar>;
}
/** Caller-owned copy of a delivery, valid only before expires_at. */
export interface SyncSnapshot {
  workload_id: string;
  environment: string;
  generation: number;
  expires_at: string;
  flags: FlagDecision[];
  config?: ChannelSnapshot;
}
/** Sync once or run a cancellable foreground loop. Failures clear the local cache. */
export interface SyncAgent {
  sync(signal?: AbortSignal): Promise<SyncSnapshot>;
  current(): SyncSnapshot;
  run(signal: AbortSignal, notify?: (error?: HostedError) => void): Promise<void>;
}

function flags(env: unknown, keys: unknown): asserts keys is string[] {
  check(
    id(env) &&
      Array.isArray(keys) &&
      keys.length <= 64 &&
      keys.every(id) &&
      new Set(keys).size === keys.length,
  );
}
function options(input: AgentOptions): AgentOptions {
  const o = snapshot(input, 24 << 10);
  check(
    record(o) &&
      exact(o, [
        'workload_id',
        'environment',
        'keys',
        ...(Object.hasOwn(o, 'config') ? ['config'] : []),
      ]) &&
      id(o.workload_id) &&
      id(o.environment),
  );
  flags(o.environment, o.keys);
  const c = o.config;
  if (c !== undefined) {
    check(
      !o.environment.includes(':') &&
        exact(c, ['repository', 'authoring_workspace', 'profile', 'keys']) &&
        id(c.repository) &&
        name(c.authoring_workspace) &&
        name(c.profile) &&
        Array.isArray(c.keys) &&
        c.keys.length > 0 &&
        o.keys.length + c.keys.length <= 64 &&
        new Set(c.keys).size === c.keys.length &&
        c.keys.every(
          (k) => typeof k === 'string' && k.length <= 256 && /^value(\.[A-Za-z0-9_-]+)+$/.test(k),
        ),
    );
  } else check(o.keys.length);
  return o as unknown as AgentOptions;
}
function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

function decisions(raw: unknown, keys: readonly string[]): FlagDecision[] {
  check(Array.isArray(raw) && raw.length === keys.length, 'integrity_failure');
  return raw.map((r, i) => {
    check(
      exact(r, ['key', 'enabled', 'generation']) &&
        r.key === keys[i] &&
        typeof r.enabled === 'boolean' &&
        positive(r.generation),
      'integrity_failure',
    );
    return { key: keys[i]!, enabled: r.enabled, generation: r.generation };
  });
}
function delivery(raw: unknown, o: AgentOptions, expires_at: string): SyncSnapshot {
  const c = o.config;
  check(
    exact(raw, ['workload_id', 'environment', 'generation', 'flags', ...(c ? ['config'] : [])]) &&
      raw.workload_id === o.workload_id &&
      raw.environment === o.environment &&
      positive(raw.generation),
    'integrity_failure',
  );
  const out: SyncSnapshot = {
    workload_id: o.workload_id,
    environment: o.environment,
    generation: raw.generation,
    flags: decisions(raw.flags, o.keys),
    expires_at,
  };
  if (c) {
    const d = raw.config;
    check(
      exact(d, [
        'repository',
        'authoring_workspace',
        'profile',
        'revision',
        'channel_generation',
        'values',
      ]) &&
        d.repository === c.repository &&
        d.authoring_workspace === c.authoring_workspace &&
        d.profile === c.profile &&
        positive(d.channel_generation) &&
        typeof d.revision === 'string' &&
        /^sha256:[a-f0-9]{64}$/.test(d.revision) &&
        record(d.values) &&
        Object.keys(d.values).length === c.keys.length,
      'integrity_failure',
    );
    for (const k of c.keys) {
      const v = d.values[k];
      check(
        Object.hasOwn(d.values, k) &&
          (v === null ||
            typeof v === 'string' ||
            typeof v === 'boolean' ||
            Number.isSafeInteger(v)),
        'integrity_failure',
      );
    }
    out.config = d as unknown as ChannelSnapshot;
  }
  return out;
}

/** Check bytes from a trusted native agent's private file against the expected
 * scope, complete selection and one-minute lease. Never accept a caller's path. */
export function parseSnapshot(
  bytes: Uint8Array,
  tenant: string,
  workspace: string,
  input: AgentOptions,
): SyncSnapshot {
  const o = options(input);
  check(id(tenant) && id(workspace));
  const raw = decode(bytes, 1 << 20, 'integrity_failure');
  check(record(raw), 'integrity_failure');
  const { format, tenant_account, workspace: space, expires_at, ...data } = raw;
  check(format === (o.config ? 'cnosc/sync/v1' : 'cnosc/flags/v1'), 'integrity_failure');
  check(tenant_account === tenant && space === workspace, 'denied');
  check(
    typeof expires_at === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(expires_at),
    'integrity_failure',
  );
  const now = Date.now(),
    end = Date.parse(expires_at);
  check(Number.isFinite(end) && end <= now + 60000, 'integrity_failure');
  check(end > now, 'unavailable');
  return delivery(data, o, expires_at);
}

type Post = ReturnType<typeof endpoint>;
export function controls(post: Post) {
  async function evaluateFlags(
    environment: string,
    keys: readonly string[],
    signal?: AbortSignal,
  ): Promise<FlagDecision[]> {
    const s = snapshot({ environment, keys });
    check(record(s));
    flags(s.environment, s.keys);
    check(s.keys.length);
    const result = await post('/v1/flags/evaluate', JSON.stringify(s), undefined, signal);
    check(!signal?.aborted, 'cancelled');
    return decisions(result, s.keys);
  }
  async function flag(environment: string, key: string, signal?: AbortSignal): Promise<boolean> {
    return (await evaluateFlags(environment, [key], signal))[0]!.enabled;
  }
  function createAgent(input: AgentOptions): SyncAgent {
    const o = options(input);
    const request = {
      environment: o.environment,
      keys: o.keys,
      ...(o.config ? { config: o.config } : {}),
    };
    let active: SyncSnapshot | undefined,
      busy = false;
    function current(): SyncSnapshot {
      check(active && Date.parse(active.expires_at) > Date.now(), 'unavailable');
      return structuredClone(active);
    }
    async function sync(cancel?: AbortSignal): Promise<SyncSnapshot> {
      check(!busy, 'conflict');
      busy = true;
      try {
        return await cycle(cancel);
      } finally {
        busy = false;
      }
    }
    async function cycle(cancel?: AbortSignal): Promise<SyncSnapshot> {
      const timeout = AbortSignal.timeout(30000);
      const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
      try {
        const expires = new Date(Date.now() + 60000).toISOString();
        const raw = await post('/v1/agents/pull', JSON.stringify(request), undefined, signal);
        check(record(raw) && opaque(raw.receipt), 'integrity_failure');
        const { receipt, ...data } = raw;
        const next = delivery(data, o, expires);
        const ack = await post(
          '/v1/agents/ack',
          JSON.stringify({ ...request, receipt }),
          undefined,
          signal,
        );
        check(exact(ack, ['acknowledged']) && ack.acknowledged === true, 'integrity_failure');
        check(!signal.aborted, 'cancelled');
        active = next;
        return current();
      } catch (e) {
        active = undefined;
        throw e instanceof HostedError ? e : new HostedError('unavailable');
      }
    }
    async function run(signal: AbortSignal, notify?: (error?: HostedError) => void): Promise<void> {
      check(!busy, 'conflict');
      busy = true;
      try {
        while (!signal.aborted) {
          let failure: HostedError | undefined;
          try {
            await cycle(signal);
          } catch (e) {
            failure = e instanceof HostedError ? e : new HostedError('unavailable');
          }
          if (signal.aborted) break;
          notify?.(failure);
          try {
            await delay(10000, undefined, { signal });
          } catch {
            if (!signal.aborted) throw new HostedError('unavailable');
          }
        }
      } finally {
        busy = false;
        active = undefined;
      }
    }
    return Object.freeze({ sync, current, run });
  }
  return { evaluateFlags, flag, createAgent };
}
