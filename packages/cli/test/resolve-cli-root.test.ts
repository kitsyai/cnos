import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { parseArgs } from '../src/cli/parseArgs.js';
import { resolveCliRoot, userProjectRoot } from '../src/cli/resolveCliRoot.js';

const created: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cnos-root-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('resolveCliRoot', () => {
  it('parses --user as a global flag', () => {
    expect(parseArgs(['secret', 'list', '--user']).options.user).toBe(true);
  });

  it('places the user project under the home directory or CNOS_HOME', () => {
    expect(userProjectRoot({}, '/home/dev')).toBe(path.join('/home/dev', '.cnos', 'user'));
    expect(userProjectRoot({ CNOS_HOME: '/srv/cnos' }, '/home/dev')).toBe(path.resolve('/srv/cnos', 'user'));
  });

  it('lets init create the user project and refuses other commands until it exists', async () => {
    const homeDir = await tempDir();
    const userRoot = userProjectRoot({}, homeDir);

    await expect(resolveCliRoot({ command: 'init', user: true, env: {}, homeDir })).resolves.toBe(userRoot);
    await expect(resolveCliRoot({ command: 'secret', user: true, env: {}, homeDir })).rejects.toThrow(
      /cnos init --user/,
    );

    await mkdir(userRoot, { recursive: true });
    await writeFile(path.join(userRoot, '.cnosrc.yml'), 'root: ./.cnos\n');
    await expect(resolveCliRoot({ command: 'secret', user: true, env: {}, homeDir })).resolves.toBe(userRoot);
  });

  it('rejects --root together with --user', async () => {
    await expect(resolveCliRoot({ command: 'read', root: '/x', user: true })).rejects.toThrow(/either --root or --user/);
  });

  it('uses CNOS_ROOT only where no project is discovered', async () => {
    const outside = await tempDir();
    const repo = await tempDir();
    await writeFile(path.join(repo, '.cnosrc.yml'), 'root: ./.cnos\n');
    const nested = path.join(repo, 'packages', 'api');
    await mkdir(nested, { recursive: true });
    const env = { CNOS_ROOT: '/fallback/project' };

    await expect(resolveCliRoot({ command: 'read', cwd: outside, env })).resolves.toBe('/fallback/project');
    await expect(resolveCliRoot({ command: 'read', cwd: nested, env })).resolves.toBeUndefined();
    await expect(resolveCliRoot({ command: 'read', cwd: outside, env: {} })).resolves.toBeUndefined();
    await expect(resolveCliRoot({ command: 'init', cwd: outside, env })).resolves.toBeUndefined();
    await expect(resolveCliRoot({ command: 'read', root: '/explicit', cwd: outside, env })).resolves.toBe('/explicit');
  });
});
