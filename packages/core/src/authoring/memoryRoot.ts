import path from 'node:path';
import type { AuthoringFile, AuthoringIO, AuthoringPolicy } from '../types/authoring.js';

// An absolute virtual location, never materialized. Resolving paths never consults cwd.
export const AUTHORING_ROOT =
  path.sep === '\\' ? 'C:\\__cnos_authoring__\\.cnos' : '/__cnos_authoring__/.cnos';

export class AuthoringInputError extends Error {
  constructor(readonly kind: 'input' | 'limit') {
    super(kind);
  }
}

export function authoringLimit(value: number | undefined, ceiling: number): number {
  if (value === undefined) return ceiling;
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling)
    throw new AuthoringInputError('limit');
  return value;
}

/** Copies bytes synchronously so caller mutation cannot change an in-flight validation. */
export function memoryRoot(
  files: readonly AuthoringFile[],
  policy: AuthoringPolicy,
): {
  io: AuthoringIO;
  files: Array<{ path: string; text: string }>;
} {
  const maxFiles = authoringLimit(policy.maxFiles, 1024);
  const maxBytes = authoringLimit(policy.maxBytes, 8 * 1024 * 1024);
  if (!Array.isArray(files) || files.length === 0 || files.length > maxFiles)
    throw new AuthoringInputError('limit');
  let total = 0;
  const names = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const copied = files.map((file) => {
    if (!file || typeof file.path !== 'string' || !(file.bytes instanceof Uint8Array))
      throw new AuthoringInputError('input');
    const name: string = file.path;
    if (
      name.length > 512 ||
      name.startsWith('/') ||
      name.includes('\\') ||
      path.posix.normalize(name) !== name ||
      name
        .split('/')
        .some(
          (part) =>
            !part ||
            part === '.' ||
            part === '..' ||
            /[<>:"|?*]/.test(part) ||
            [...part].some((character) => character.charCodeAt(0) < 32) ||
            /[. ]$/.test(part) ||
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
            part.toLowerCase() === '.git',
        )
    ) {
      throw new AuthoringInputError('input');
    }
    const lower = name.toLowerCase();
    for (const other of names) {
      if (other === lower || other.startsWith(lower + '/') || lower.startsWith(other + '/'))
        throw new AuthoringInputError('input');
    }
    names.add(lower);
    total += file.bytes.byteLength;
    if (total > maxBytes) throw new AuthoringInputError('limit');
    return { path: name, text: decoder.decode(file.bytes.slice()) };
  });
  const content = new Map(copied.map((file) => [file.path, file.text]));
  const relative = (target: string): string => {
    if (!path.isAbsolute(target)) throw new AuthoringInputError('input');
    const rel = path.relative(AUTHORING_ROOT, target).split(path.sep).join('/');
    if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel))
      throw new AuthoringInputError('input');
    return rel;
  };
  const io: AuthoringIO = {
    async readText(target) {
      const found = content.get(relative(target));
      if (found === undefined) throw new AuthoringInputError('input');
      return found;
    },
    async exists(target) {
      const rel = relative(target);
      return (
        rel === '' || content.has(rel) || copied.some((file) => file.path.startsWith(rel + '/'))
      );
    },
    async list(target) {
      const rel = relative(target);
      const prefix = rel ? rel + '/' : '';
      const children = new Map<string, boolean>();
      for (const file of copied) {
        if (!file.path.startsWith(prefix)) continue;
        const parts = file.path.slice(prefix.length).split('/');
        children.set(parts[0]!, parts.length > 1);
      }
      return [...children].map(([name, directory]) => ({ name, directory }));
    },
  };
  return { io, files: copied };
}
