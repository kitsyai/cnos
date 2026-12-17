import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * The user-level CNOS project: one project per user that any directory can
 * use, for settings and secrets that belong to the person rather than a repo.
 */
export function userProjectRoot(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
): string {
  const cnosHome = env.CNOS_HOME?.trim();
  return path.join(cnosHome ? path.resolve(cnosHome) : path.join(homeDir, '.cnos'), 'user');
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

// Mirrors core discovery (the working directory plus three parents). Kept local
// because the CLI bundle must not pull @kitsy/cnos-core in at runtime.
async function hasDiscoverableProject(startDir: string): Promise<boolean> {
  let current = path.resolve(startDir);

  for (let depth = 0; depth <= 3; depth += 1) {
    if (await exists(path.join(current, '.cnosrc.yml'))) {
      return true;
    }

    const parent = path.dirname(current);

    if (parent === current) {
      break;
    }

    current = parent;
  }

  return false;
}

const COMMANDS_WITHOUT_PROJECT = new Set(['init', 'help', 'help-ai', 'version']);

/**
 * Decide which project this invocation targets. An explicit choice always
 * wins; a project discovered from the working directory comes next, so a
 * repo's own configuration is never shadowed; CNOS_ROOT is the fallback for
 * directories that have no project of their own.
 */
export async function resolveCliRoot(input: {
  command: string;
  root?: string;
  user?: boolean;
  cwd?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
}): Promise<string | undefined> {
  const env = input.env ?? process.env;

  if (input.root && input.user) {
    throw new Error('Use either --root or --user, not both.');
  }

  if (input.root) {
    return input.root;
  }

  if (input.user) {
    const userRoot = userProjectRoot(env, input.homeDir);

    if (input.command !== 'init' && !(await exists(path.join(userRoot, '.cnosrc.yml')))) {
      throw new Error(`No user-level CNOS project at ${userRoot}. Run cnos init --user first.`);
    }

    return userRoot;
  }

  if (COMMANDS_WITHOUT_PROJECT.has(input.command)) {
    return undefined;
  }

  const fallback = env.CNOS_ROOT?.trim();

  if (fallback && !(await hasDiscoverableProject(input.cwd ?? process.cwd()))) {
    return fallback;
  }

  return undefined;
}
