import path from 'node:path';
import type { AuthoringIO, AuthoringIssue } from '../types/authoring.js';
import type { ManifestFile, NormalizedManifest } from '../types/manifest.js';
import { parseYaml } from '../utils/yaml.js';
import { isSecretReference } from '../utils/secretStore.js';
import { AUTHORING_ROOT, AuthoringInputError } from './memoryRoot.js';

const namePattern = /^[A-Za-z0-9_-]{1,64}$/;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function secretTree(value: unknown, depth = 0): boolean {
  if (depth > 64 || !object(value)) return false;
  if (isSecretReference(value)) {
    return (
      value.ref.trim().length > 0 &&
      Object.keys(value).every((key) => ['provider', 'vault', 'ref'].includes(key)) &&
      [value.provider, value.vault].every(
        (part) => part === undefined || (typeof part === 'string' && part.trim().length > 0),
      )
    );
  }
  return Object.values(value).every((part) => secretTree(part, depth + 1));
}

/** Hosted support policy, not a second resolver and not a universal secret scanner. */
export async function inspectTree(
  files: Array<{ path: string; text: string }>,
  io: AuthoringIO,
  raw: ManifestFile,
  manifest: NormalizedManifest,
): Promise<{
  issues: AuthoringIssue[];
  workspaces: string[];
  profiles: string[];
  supported: boolean;
}> {
  const issues: AuthoringIssue[] = [];
  let supported = true;
  const unsupported = (file?: number): void => {
    supported = false;
    issues.push({ code: 'unsupported', ...(file !== undefined ? { file } : {}) });
  };
  const workspaces = new Set(Object.keys(manifest.workspaces.items));
  workspaces.add(
    manifest.workspaces.default ?? (workspaces.size ? [...workspaces][0]! : 'default'),
  );
  const profiles = new Set([manifest.profiles.default]);
  if (manifest.workspaces.global.enabled) unsupported();
  if (manifest.profiles.resolveFrom[0] !== 'cli.profile') unsupported();
  if (
    raw.plugins?.loaders?.some((id) => !['filesystem-values', 'filesystem-secrets'].includes(id)) ||
    raw.plugins?.validators?.some((id) => id !== 'basic-schema') ||
    (raw.plugins?.resolver && raw.plugins.resolver !== 'profile-aware')
  )
    unsupported();
  if (
    Object.keys(raw.sources ?? {}).some(
      (id) => !['filesystem-values', 'filesystem-secrets'].includes(id),
    )
  )
    unsupported();
  for (const source of Object.values(raw.sources ?? {})) {
    if (
      Object.keys(source).some((key) => key !== 'root') ||
      (source.root !== undefined && source.root !== './' && source.root !== '.')
    )
      unsupported();
  }
  // Custom sensitive namespaces are inspected but not loaded by the canonical filesystem plugin.
  if (Object.entries(manifest.namespaces).some(([id, def]) => id !== 'secret' && def.sensitive))
    unsupported();
  // Inspect before-normalization input: the canonical normalizer may discard
  // malformed auth slots. That is not hosted-policy approval of those bytes.
  for (const source of Object.values(raw.varSources ?? {})) {
    for (const ref of [
      ...Object.values(source.auth ?? {}),
      ...(source.verify === undefined ? [] : [source.verify]),
    ]) {
      if (typeof ref !== 'string' || !/^secret\.[A-Za-z0-9_.-]+$/.test(ref))
        issues.push({ code: 'inline-secret' });
    }
  }
  for (const [key, rule] of Object.entries(raw.schema ?? {})) {
    if (
      key.startsWith('secret.') &&
      Object.prototype.hasOwnProperty.call(rule, 'default') &&
      !secretTree(rule.default)
    ) {
      issues.push({ code: 'inline-secret' });
    }
  }
  for (const vault of Object.values(raw.vaults ?? {})) {
    for (const definition of [vault, ...(vault.fallback ?? [])]) {
      const auth = definition.auth;
      if (!auth) continue;
      if (
        Object.keys(auth).some((key) => !['method', 'token', 'passphrase', 'config'].includes(key))
      ) {
        issues.push({ code: 'inline-secret' });
      }
      for (const field of [auth.token, auth.passphrase]) {
        if (
          field !== undefined &&
          (!object(field) ||
            Object.keys(field).some((key) => key !== 'from') ||
            !Array.isArray(field.from) ||
            !field.from.every((v) => typeof v === 'string'))
        )
          issues.push({ code: 'inline-secret' });
      }
      // Provider-specific auth config needs a separately reviewed policy; do not guess secret keys.
      if (auth.config && Object.keys(auth.config).length) unsupported();
    }
  }
  for (const [index, file] of files.entries()) {
    const segments = file.path.split('/');
    const workspace = /^workspaces\/([^/]+)\//.exec(file.path)?.[1];
    if (workspace) workspaces.add(workspace);
    const profile = /(?:^|\/)profiles\/([^/.]+)(?:\.yml|\/)/.exec(file.path)?.[1];
    if (profile) profiles.add(profile);
    const overlay = /(?:^|\/)(?:values|secrets)\/([^/]+)\//.exec(file.path)?.[1];
    if (overlay) profiles.add(overlay);
    if (!/\.(ya?ml|json)$/i.test(file.path)) {
      unsupported(index);
      continue;
    }
    const document = file.path.endsWith('.json')
      ? (JSON.parse(file.text) as unknown)
      : parseYaml<unknown>(file.text);
    const seen = new Set<object>();
    const walk = async (value: unknown, depth: number): Promise<void> => {
      if (depth > 64) throw new AuthoringInputError('limit');
      if (!value || typeof value !== 'object') return;
      if (seen.has(value)) throw new AuthoringInputError('input');
      seen.add(value);
      if (object(value) && '$file' in value) {
        if (
          typeof value.$file !== 'string' ||
          !(await io.exists(path.resolve(path.dirname(AUTHORING_ROOT), value.$file)))
        ) {
          throw new AuthoringInputError('input');
        }
      }
      for (const part of Object.values(value)) await walk(part, depth + 1);
      seen.delete(value);
    };
    await walk(document, 0);
    if (segments.includes('secrets') && !secretTree(document))
      issues.push({ code: 'inline-secret', file: index });
    if (/\/profiles\/[^/]+\.yml$/.test('/' + file.path) && object(document)) {
      const parents = Array.isArray(document.extends)
        ? document.extends
        : document.extends
          ? [document.extends]
          : [];
      for (const parent of parents) {
        if (typeof parent !== 'string') throw new AuthoringInputError('input');
        profiles.add(parent.trim());
      }
      if (object(document.activate)) {
        if ('envFiles' in document.activate) unsupported(index);
        // Only approve secret layers covered by the literal secrets/ scan above.
        // The runtime also accepts arbitrary paths, including parent traversal.
        const layers = document.activate.secrets;
        if (
          layers !== undefined &&
          (!Array.isArray(layers) ||
            layers.some(
              (entry) =>
                typeof entry !== 'string' ||
                !/^(?:(?:\.\/)?secrets\/)?[A-Za-z0-9_-]+$/.test(entry.trim()),
            ))
        ) {
          unsupported(index);
        }
      }
    }
  }
  if ([...workspaces, ...profiles].some((name) => !namePattern.test(name)))
    throw new AuthoringInputError('input');
  return { issues, supported, workspaces: [...workspaces].sort(), profiles: [...profiles].sort() };
}
