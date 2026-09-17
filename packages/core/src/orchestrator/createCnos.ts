import { appendMetaEntries } from './metaEntries.js';
import { resolveAuthoringGraph } from './resolveAuthoringGraph.js';
import { loadManifest } from '../manifest/loadManifest.js';
import { loadWorkspaceFile } from '../manifest/loadWorkspaceFile.js';
import { ensureProjectionAllowed } from '../promotions/validatePromotion.js';
import type { CnosCreateOptions, CnosRuntime } from '../types/core.js';
import { createRuntime } from './runtime.js';
import { batchResolveSecrets } from '../secrets/batchResolve.js';
import { SecretCache } from '../secrets/secretCache.js';

export async function createCnos(options: CnosCreateOptions = {}): Promise<CnosRuntime> {
  const loadedManifest = await loadManifest({
    ...(options.root ? { root: options.root } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.processEnv ? { processEnv: options.processEnv } : {}),
    ...(options.cacheMode ? { cacheMode: options.cacheMode } : {}),
    ...(typeof options.cacheTtlSeconds === 'number' ? { cacheTtlSeconds: options.cacheTtlSeconds } : {}),
    ...(options.forceRefresh ? { forceRefresh: true } : {}),
  });
  for (const key of loadedManifest.manifest.public.promote) {
    ensureProjectionAllowed(loadedManifest.manifest, key, 'public');
  }
  const workspaceFile = await loadWorkspaceFile(loadedManifest.consumerRoot);
  const { promotedGraph, activeProfile, plugins } = await resolveAuthoringGraph(loadedManifest, workspaceFile?.config, options);
  const secretCache =
    options.secretResolution === 'lazy'
      ? new SecretCache()
      : await batchResolveSecrets(
          promotedGraph,
          loadedManifest.manifest,
          options.processEnv,
          options.secretVaultProviders,
        );

  const runtime = createRuntime(
    loadedManifest.manifest,
    appendMetaEntries({
      ...promotedGraph,
      profileSource: activeProfile.source,
    }, options.cnosVersion),
    plugins,
    secretCache,
    options.processEnv,
    options.cnosVersion,
    options.secretVaultProviders,
    options.cliArgs,
    options.patchFile,
    options.varSourceProviders,
  );

  // Prefetch var groups + start pollers during ready() (required-group failure rejects here).
  const startVars = (runtime as { __startVars?: () => Promise<void> }).__startVars;

  if (typeof startVars === 'function') {
    await startVars();
  }

  return runtime;
}
