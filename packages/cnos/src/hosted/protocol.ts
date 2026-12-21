export const CONFIG = 'config/cnos/v1';
export const SECRET = 'vault/secret/v1';

export type FailureCode =
  | 'invalid_request'
  | 'denied'
  | 'not_found'
  | 'conflict'
  | 'idempotency_conflict'
  | 'external_effect_uncertain'
  | 'quota_exceeded'
  | 'integrity_failure'
  | 'unsupported'
  | 'cancelled'
  | 'unavailable';

/** All public failures have a fixed code with no upstream message or selectors. */
export class HostedError extends Error {
  constructor(readonly code: FailureCode) {
    super(code);
    this.name = 'HostedError';
  }
}
export function check(ok: unknown, code: FailureCode = 'invalid_request'): asserts ok {
  if (!ok) throw new HostedError(code);
}

export interface Binding {
  origin: string;
  tenant: string;
  workspace: string;
  token: (signal: AbortSignal) => string | Promise<string>;
  /** Optional trusted PEM CA bundle, independent of the selection. */
  ca?: string;
  allowLoopbackHTTP?: boolean;
}
export interface Descriptor {
  provider: 'kaa';
  vault: string;
  ref: string;
}
export interface ConfigRequest {
  contract: typeof CONFIG;
  tenant_account: string;
  workspace: string;
  repository: string;
  revision: string;
  authoring_workspace: string;
  profile: string;
  keys: readonly string[];
}
export interface SecretRequest {
  contract: typeof SECRET;
  tenant_account: string;
  workspace: string;
  access_id: string;
  secret: Descriptor;
}
export type Scalar = string | boolean | number | null;
export interface ConfigResult {
  contract: typeof CONFIG;
  revision: string;
  values: Record<string, Scalar>;
  secret_refs: Record<string, Descriptor>;
}

export function record(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}
export function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    record(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}
const reserved = new Set(
  'default reserved system root admin public global none null undefined unknown anonymous all host nil 00000000-0000-0000-0000-000000000000'.split(
    ' ',
  ),
);
export function id(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v) &&
    !reserved.has(v.toLowerCase())
  );
}
export function name(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v);
}
export function opaque(v: unknown): v is string {
  return typeof v === 'string' && /^[a-f0-9]{32}$/.test(v);
}

/** Parse the entire raw ASCII locator without URL decoding or host discovery. */
export function parseKaaReference(ref: string) {
  check(typeof ref === 'string' && ref.length <= 428 && ref.startsWith('kaa://v1/'));
  const parts = ref.slice(9).split('/');
  const [tenant, workspace, container, version] = parts;
  check(parts.length === 4 && id(tenant) && id(workspace) && id(container) && opaque(version));
  return { tenant, workspace, container, version };
}

export function descriptor(d: unknown): asserts d is Descriptor {
  check(
    exact(d, ['provider', 'vault', 'ref']) &&
      d.provider === 'kaa' &&
      name(d.vault) &&
      typeof d.ref === 'string',
  );
  parseKaaReference(d.ref);
}

export function selection(s: unknown): asserts s is ConfigRequest {
  check(
    exact(s, [
      'contract',
      'tenant_account',
      'workspace',
      'repository',
      'revision',
      'authoring_workspace',
      'profile',
      'keys',
    ]) &&
      s.contract === CONFIG &&
      id(s.tenant_account) &&
      id(s.workspace) &&
      id(s.repository) &&
      typeof s.revision === 'string' &&
      /^sha256:[a-f0-9]{64}$/.test(s.revision) &&
      name(s.authoring_workspace) &&
      name(s.profile),
  );
  const keys = s.keys;
  check(
    Array.isArray(keys) &&
      keys.length >= 1 &&
      keys.length <= 64 &&
      new Set(keys).size === keys.length,
  );
  for (const key of keys)
    check(
      typeof key === 'string' &&
        key.length <= 256 &&
        /^(value|secret)(\.[A-Za-z0-9_-]+)+$/.test(key),
    );
}

/** A selector cannot choose either service origin. */
export function pinnedSelection(
  root: string,
  workspace: string,
  profile: string,
  keys: readonly string[],
): ConfigRequest {
  check(typeof root === 'string' && root.length <= 512);
  const match = /^cnos:\/\/v1\/([^/]+)\/([^/]+)\/([^/@]+)@(sha256:[a-f0-9]{64})$/.exec(root);
  check(match);
  const s = {
    contract: CONFIG,
    tenant_account: match[1],
    workspace: match[2],
    repository: match[3],
    revision: match[4],
    authoring_workspace: workspace,
    profile,
    keys,
  };
  selection(s);
  return { ...s, keys: [...keys] };
}
