import { controls } from './sync.js';
export { parseSnapshot } from './sync.js';
export type {
  FlagDecision,
  AgentOptions,
  ChannelSelection,
  ChannelSnapshot,
  SyncSnapshot,
  SyncAgent,
} from './sync.js';
import { randomBytes } from 'node:crypto';
import { decode, snapshot } from './json.js';
import { beforeDispatch, endpoint } from './transport.js';
import {
  CONFIG,
  SECRET,
  HostedError,
  check,
  exact,
  record,
  name,
  id,
  opaque,
  selection,
  descriptor,
  parseKaaReference,
  pinnedSelection,
  type Binding,
  type ConfigRequest,
  type ConfigResult,
  type Descriptor,
  type SecretRequest,
  type Scalar,
} from './protocol.js';

export { CONFIG, SECRET, HostedError, parseKaaReference, pinnedSelection } from './protocol.js';
export type {
  Binding,
  ConfigRequest,
  ConfigResult,
  Descriptor,
  SecretRequest,
  FailureCode,
  Scalar,
} from './protocol.js';

/** One attempt identity for one intentional Kaa access. */
export function newAccessID() {
  return randomBytes(16).toString('hex');
}

async function envelope(contract: string, fn: () => Promise<unknown>) {
  try {
    const bytes = Buffer.from(JSON.stringify(await fn()));
    check(bytes.length <= 1 << 20, 'integrity_failure');
    return bytes;
  } catch (e) {
    return Buffer.from(
      JSON.stringify({ contract, error: e instanceof HostedError ? e.code : 'unavailable' }),
    );
  }
}

function validateResult(raw: unknown, s: ConfigRequest): ConfigResult {
  try {
    check(
      exact(raw, ['contract', 'revision', 'values', 'secret_refs']) &&
        raw.contract === CONFIG &&
        raw.revision === s.revision,
    );
    const { values, secret_refs } = raw;
    check(
      record(values) &&
        record(secret_refs) &&
        Object.keys(values).length + Object.keys(secret_refs).length === s.keys.length,
    );
    for (const k of s.keys) {
      if (k.startsWith('value.')) {
        const v = values[k];
        check(
          Object.hasOwn(values, k) &&
            (v === null ||
              typeof v === 'boolean' ||
              typeof v === 'string' ||
              Number.isSafeInteger(v)),
        );
      } else {
        check(Object.hasOwn(secret_refs, k));
        descriptor(secret_refs[k]);
      }
    }
    return {
      contract: CONFIG,
      revision: s.revision,
      values: values as ConfigResult['values'],
      secret_refs: secret_refs as ConfigResult['secret_refs'],
    };
  } catch {
    throw new HostedError('integrity_failure');
  }
}

/** Direct, typed and neutral JSON reads from one trusted CNOSC origin. */
export function createConfigClient(binding: Binding) {
  const { tenant, workspace } = binding;
  const post = endpoint('cnosc', binding);
  async function readConfig(input: ConfigRequest, signal?: AbortSignal) {
    const s = snapshot(input);
    selection(s);
    check(s.tenant_account === tenant && s.workspace === workspace, 'denied');
    const raw = await post('/v1/config/read', JSON.stringify(s), undefined, signal);
    check(!signal?.aborted, 'cancelled');
    return validateResult(raw, s);
  }
  return Object.freeze({
    ...controls(post),
    readConfig,
    readJSON: (bytes: Uint8Array, signal?: AbortSignal) =>
      envelope(CONFIG, async () => {
        const input = decode(bytes, 16 << 10, 'invalid_request');
        selection(input);
        return readConfig(input, signal);
      }),
  });
}

/** A read-only Kaa provider bound to an explicit alias and workload scope. */
export function createKaaVault(alias: string, binding: Binding) {
  check(name(alias));
  const { tenant, workspace } = binding;
  const post = endpoint('kaa', binding);
  function checkBinding(d: Descriptor, account: string, space: string) {
    descriptor(d);
    const ref = parseKaaReference(d.ref);
    check(
      account === tenant &&
        space === workspace &&
        d.vault === alias &&
        ref.tenant === tenant &&
        ref.workspace === workspace,
      'denied',
    );
    return ref;
  }

  async function readSecret(input: SecretRequest, signal?: AbortSignal) {
    const s = snapshot(input);
    check(
      exact(s, ['contract', 'tenant_account', 'workspace', 'access_id', 'secret']) &&
        s.contract === SECRET &&
        id(s.tenant_account) &&
        id(s.workspace) &&
        opaque(s.access_id),
    );
    descriptor(s.secret);
    const { container, version } = checkBinding(s.secret, s.tenant_account, s.workspace);
    const raw = await post(
      '/v1/containers/' + container + '/versions/' + version + '/access',
      '',
      s.access_id,
      signal,
    );
    check(!signal?.aborted, 'external_effect_uncertain');
    check(
      exact(raw, ['payload_base64']) &&
        typeof raw.payload_base64 === 'string' &&
        raw.payload_base64.length <= 87384,
      'integrity_failure',
    );
    const bytes = Buffer.from(raw.payload_base64, 'base64');
    if (!bytes.length || bytes.length > 65536 || bytes.toString('base64') !== raw.payload_base64) {
      bytes.fill(0);
      throw new HostedError('integrity_failure');
    }
    return bytes;
  }
  async function readText(input: SecretRequest, signal?: AbortSignal) {
    const bytes = await readSecret(input, signal);
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new HostedError('unsupported');
    } finally {
      bytes.fill(0);
    }
  }
  return Object.freeze({
    checkBinding,
    readSecret,
    readText,
    readJSON: (bytes: Uint8Array, signal?: AbortSignal) =>
      envelope(SECRET, async () => {
        const value = await readSecret(
          decode(bytes, 16 << 10, 'invalid_request') as SecretRequest,
          signal,
        );
        try {
          return { contract: SECRET, payload_base64: value.toString('base64') };
        } finally {
          value.fill(0);
        }
      }),
  });
}

export interface HostedOptions {
  root: string;
  workspace: string;
  profile: string;
  keys: readonly string[];
  config: ReturnType<typeof createConfigClient>;
  vaults?: Readonly<Record<string, ReturnType<typeof createKaaVault>>>;
  /** Private reconciliation hook. Do not log the attempt ID. */
  onAccess?: (accessID: string) => void | Promise<void>;
}

/** Validate a complete selection, then reauthorize each async application read. */
export async function createHostedCnos(options: HostedOptions, signal?: AbortSignal) {
  const { config, onAccess } = options;
  const vaults = new Map(Object.entries(options.vaults ?? {}));
  const s = pinnedSelection(options.root, options.workspace, options.profile, options.keys);
  function resolve(d: Descriptor) {
    const provider = vaults.get(d.vault);
    check(provider, 'denied');
    provider.checkBinding(d, s.tenant_account, s.workspace);
    return provider;
  }
  const preflight = await config.readConfig(s, signal);
  for (const d of Object.values(preflight.secret_refs)) resolve(d);
  async function read(key: string, cancel?: AbortSignal): Promise<Scalar> {
    check(s.keys.includes(key), 'denied');
    const result = await config.readConfig({ ...s, keys: [key] }, cancel);
    if (Object.hasOwn(result.values, key)) return result.values[key]!;
    const d = result.secret_refs[key]!;
    const provider = resolve(d);
    const access_id = newAccessID();
    if (onAccess) {
      const timeout = AbortSignal.timeout(30000);
      const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
      await beforeDispatch(() => onAccess(access_id), signal);
      check(!signal.aborted, 'cancelled');
    }
    return provider.readText(
      {
        contract: SECRET,
        tenant_account: s.tenant_account,
        workspace: s.workspace,
        secret: d,
        access_id,
      },
      cancel,
    );
  }
  return Object.freeze({
    read,
    require: read,
    value: (path: string, cancel?: AbortSignal) =>
      read(path.startsWith('value.') ? path : 'value.' + path, cancel),
    secret: (path: string, cancel?: AbortSignal) =>
      read(path.startsWith('secret.') ? path : 'secret.' + path, cancel) as Promise<string>,
  });
}
