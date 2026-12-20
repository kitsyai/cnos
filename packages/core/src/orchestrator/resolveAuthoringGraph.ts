import type { ResolvedProfile } from '../types/profile.js';
import type { AuthoringIO } from '../types/authoring.js';
import type { CnosCreateOptions, ResolvedGraph } from '../types/core.js';
import type { LoadedManifest } from '../types/manifest.js';
import type { WorkspaceFile } from '../types/workspace.js';
import type { CnosPlugin, LoaderPlugin, ResolverPlugin } from '../types/plugin.js';
import { expandProfileChain } from '../profiles/expandProfileChain.js';
import { resolveWorkspaceContext } from '../workspaces/resolveWorkspaceContext.js';
import { resolveActiveProfile } from '../profiles/resolveActiveProfile.js';
import { createProfileAwareResolver } from '../resolvers/profileAwareResolver.js';
import { applySchemaRules } from '../validation/basicSchema.js';
import { promoteToPublic } from '../promotions/promoteToPublic.js';
import { runPipeline } from './pipeline.js';

// Shared by ordinary creation and offline authoring; hydration/startup stay with the caller.
export async function resolveAuthoringGraph(
  loadedManifest: LoadedManifest,
  workspaceFile: WorkspaceFile | undefined,
  options: CnosCreateOptions,
  io?: AuthoringIO,
): Promise<{
  promotedGraph: ResolvedGraph;
  activeProfile: ResolvedProfile;
  plugins: CnosPlugin[];
}> {
  const workspace = await resolveWorkspaceContext(loadedManifest.manifest, {
    manifestRoot: loadedManifest.manifestRoot,
    ...(io ? { io } : {}),
    ...(workspaceFile ? { workspaceFile: workspaceFile } : {}),
    ...(loadedManifest.anchoredWorkspace
      ? { anchoredWorkspace: loadedManifest.anchoredWorkspace }
      : {}),
    ...(options.workspace ? { workspace: options.workspace } : {}),
    ...(options.globalRoot ? { globalRoot: options.globalRoot } : {}),
    ...(options.processEnv ? { processEnv: options.processEnv } : {}),
  });
  const activeProfile = resolveActiveProfile(loadedManifest.manifest, {
    ...(options.profile ? { profile: options.profile } : {}),
    ...(workspaceFile ? { workspaceFile: workspaceFile } : {}),
    ...(options.processEnv ? { processEnv: options.processEnv } : {}),
  });
  const profileChain = await expandProfileChain(activeProfile.profile, {
    manifestRoot: loadedManifest.manifestRoot,
    ...(io ? { io } : {}),
    workspace,
    ...(typeof options.usePrivate === 'boolean' ? { usePrivate: options.usePrivate } : {}),
  });
  const plugins = options.plugins ?? [];
  const loaderPlugins = plugins.filter(
    (plugin): plugin is LoaderPlugin => plugin.kind === 'loader',
  );
  const resolverPlugin =
    plugins.find((plugin): plugin is ResolverPlugin => plugin.kind === 'resolver') ??
    createProfileAwareResolver();
  const entries = await runPipeline({
    manifestRoot: loadedManifest.manifestRoot,
    manifest: loadedManifest.manifest,
    profile: activeProfile.profile,
    profileChain: profileChain.profiles,
    profileActivation: profileChain.activation,
    workspace,
    plugins: loaderPlugins,
    ...(options.cliArgs ? { cliArgs: options.cliArgs } : {}),
    ...(options.processEnv ? { processEnv: options.processEnv } : {}),
  });
  const graph = await resolverPlugin.resolve(entries, {
    manifest: loadedManifest.manifest,
    profile: activeProfile.profile,
    profileChain: profileChain.profiles,
    precedenceOrder: loadedManifest.manifest.resolution.precedence,
    workspace,
  });
  const schemaApplied = applySchemaRules(graph, loadedManifest.manifest.schema);
  const promotedGraph = promoteToPublic(schemaApplied.graph, loadedManifest.manifest);
  return { promotedGraph, activeProfile, plugins };
}
