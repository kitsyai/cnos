import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  CnosManifestError,
  isDerivedValue,
  isFileReference,
  isSecretReference,
  parseYaml,
  readLocalSecret,
  resolveSecretPassphrase,
  resolveSecretStoreRoot,
  toPortablePath,
  type AuthoringIO,
  type ConfigEntry,
  type NamespaceName,
  type SecretReference,
  type WorkspaceRoot,
} from '@kitsy/cnos-core';

const YAML_EXTENSIONS = new Set(['.yml', '.yaml']);
const FILESYSTEM_PLUGIN_ID = '@kitsy/cnos/plugins/filesystem';

export interface FilesystemLoaderFile {
  absolutePath: string;
  relativePath: string;
  workspaceId: string;
}

async function existsDirectory(targetPath: string, io?: AuthoringIO): Promise<boolean> {
  if (io) return io.exists(targetPath);
  try {
    const stat = await readdir(targetPath);
    void stat;
    return true;
  } catch {
    return false;
  }
}

async function collectYamlFiles(root: string, io?: AuthoringIO): Promise<string[]> {
  const entries = io
    ? (await io.list(root)).map((item) => ({ name: item.name, isDirectory: () => item.directory, isFile: () => !item.directory }))
    : await readdir(root, { withFileTypes: true });
  const results: string[] = [];

  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const absolutePath = path.join(root, entry.name);

    if (entry.isDirectory()) {
      results.push(...(await collectYamlFiles(absolutePath, io)));
      continue;
    }

    if (entry.isFile() && YAML_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      results.push(absolutePath);
    }
  }

  return results;
}

export async function collectFilesystemLayerFiles(
  manifestRoot: string,
  workspaceRoots: WorkspaceRoot[],
  sourceRoot: string,
  activeLayers: string[],
  io?: AuthoringIO,
): Promise<FilesystemLoaderFile[]> {
  const files: FilesystemLoaderFile[] = [];
  const repoRoot = path.dirname(manifestRoot);

  for (const workspaceRoot of workspaceRoots) {
    const resolvedRoot = path.resolve(workspaceRoot.path, sourceRoot);

    for (const layer of activeLayers) {
      const layerRoot = path.join(resolvedRoot, layer);

      if (!(await existsDirectory(layerRoot, io))) {
        continue;
      }

      for (const absolutePath of await collectYamlFiles(layerRoot, io)) {
        const relativePath = path.relative(repoRoot, absolutePath);
        files.push({
          absolutePath,
          relativePath: toPortablePath(relativePath.startsWith('..') ? absolutePath : relativePath),
          workspaceId: workspaceRoot.workspaceId,
        });
      }
    }
  }

  return files;
}

function assertObjectDocument(value: unknown, filePath: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CnosManifestError('Filesystem loader expected a YAML object document', filePath);
  }

  return value as Record<string, unknown>;
}

function flattenConfigObject(
  value: Record<string, unknown>,
  options: {
    stopAtLeaf?: (entry: unknown) => boolean;
  } = {},
  prefix = '',
): Record<string, unknown> {
  return Object.entries(value).reduce<Record<string, unknown>>((accumulator, [key, nestedValue]) => {
    const nextKey = prefix ? `${prefix}.${key}` : key;

    if (
      nestedValue &&
      typeof nestedValue === 'object' &&
      !Array.isArray(nestedValue) &&
      !isDerivedValue(nestedValue) &&
      !options.stopAtLeaf?.(nestedValue)
    ) {
      Object.assign(
        accumulator,
        flattenConfigObject(nestedValue as Record<string, unknown>, options, nextKey),
      );
      return accumulator;
    }

    accumulator[nextKey] = nestedValue;
    return accumulator;
  }, {});
}

export function yamlObjectToEntries(
  document: string,
  filePath: string,
  namespace: NamespaceName,
  sourceId: string,
  workspaceId = 'default',
): ConfigEntry[] {
  const parsed = assertObjectDocument(parseYaml<unknown>(document), filePath);
  const flattened = flattenConfigObject(parsed, {
    stopAtLeaf: (value) =>
      isFileReference(value) || (namespace === 'secret' && isSecretReference(value)),
  });

  return Object.entries(flattened).map(([key, value]) => ({
    key: `${namespace}.${key}`,
    value,
    namespace,
    sourceId,
    pluginId: FILESYSTEM_PLUGIN_ID,
    workspaceId,
    origin: {
      file: filePath,
    },
  }));
}

export async function resolveSecretValue(
  value: unknown,
  processEnv?: Record<string, string | undefined>,
): Promise<unknown> {
  if (!isSecretReference(value)) {
    return value;
  }

  if (value.provider === 'local') {
    const passphrase = resolveSecretPassphrase(value.vault, processEnv);

    if (!passphrase) {
      return value;
    }

    return readLocalSecret(
      resolveSecretStoreRoot(processEnv),
      value.ref,
      {
        passphrase,
        method: 'passphrase',
      },
      value.vault,
    );
  }

  if (value.provider === 'env' || value.provider === 'environment' || value.provider === 'github-secrets') {
    const resolved = processEnv?.[value.ref];

    if (resolved === undefined) {
      return value;
    }

    return resolved;
  }

  return value;
}

export function toSecretReferenceMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!isSecretReference(value)) {
    return undefined;
  }

  return {
    secretRef: value satisfies SecretReference,
  };
}

async function resolveFileRef(fileRef: string, manifestRoot: string, io?: AuthoringIO): Promise<unknown> {
  const base = path.dirname(manifestRoot);
  const resolved = path.resolve(base, fileRef);
  const content = io ? await io.readText(resolved) : await readFile(resolved, 'utf8');
  const ext = path.extname(fileRef).toLowerCase();

  if (ext === '.json') {
    return JSON.parse(content) as unknown;
  }

  return content;
}

export async function resolveFileReferences(
  entries: ConfigEntry[],
  manifestRoot: string,
  io?: AuthoringIO,
): Promise<ConfigEntry[]> {
  return Promise.all(
    entries.map(async (entry) => {
      if (!isFileReference(entry.value)) {
        return entry;
      }

      const resolved = await resolveFileRef(entry.value.$file, manifestRoot, io);
      return { ...entry, value: resolved };
    }),
  );
}
