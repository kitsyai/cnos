import type { ConfigEntry, ResolvedEntry, ResolvedGraph } from '../types/core.js';

function buildMetaEntries(graph: ResolvedGraph, cnosVersion?: string): ConfigEntry[] {
  return [
    {
      key: 'meta.profile',
      value: graph.profile,
      namespace: 'meta',
      sourceId: 'profile-resolver',
      pluginId: 'core',
      workspaceId: graph.workspace.workspaceId,
    },
    {
      key: 'meta.cnos.version',
      value: cnosVersion ?? '0.0.0-dev',
      namespace: 'meta',
      sourceId: 'core',
      pluginId: 'core',
      workspaceId: graph.workspace.workspaceId,
    },
    {
      key: 'meta.resolved.at',
      value: graph.resolvedAt,
      namespace: 'meta',
      sourceId: 'core',
      pluginId: 'core',
      workspaceId: graph.workspace.workspaceId,
    },
    {
      key: 'meta.resolved.from',
      value: graph.profileSource,
      namespace: 'meta',
      sourceId: 'profile-resolver',
      pluginId: 'core',
      workspaceId: graph.workspace.workspaceId,
    },
    {
      key: 'meta.workspace',
      value: graph.workspace.workspaceId,
      namespace: 'meta',
      sourceId: 'workspace-resolver',
      pluginId: 'core',
      workspaceId: graph.workspace.workspaceId,
    },
    {
      key: 'meta.workspace.source',
      value: graph.workspace.workspaceSource,
      namespace: 'meta',
      sourceId: 'workspace-resolver',
      pluginId: 'core',
      workspaceId: graph.workspace.workspaceId,
    },
    {
      key: 'meta.workspace.chain',
      value: graph.workspace.workspaceChain,
      namespace: 'meta',
      sourceId: 'workspace-resolver',
      pluginId: 'core',
      workspaceId: graph.workspace.workspaceId,
    },
    {
      key: 'meta.globalRoot',
      value: graph.workspace.globalRoot ?? null,
      namespace: 'meta',
      sourceId: 'workspace-resolver',
      pluginId: 'core',
      workspaceId: graph.workspace.workspaceId,
    },
    {
      key: 'meta.global.enabled',
      value: Boolean(graph.workspace.globalRoot),
      namespace: 'meta',
      sourceId: 'workspace-resolver',
      pluginId: 'core',
      workspaceId: graph.workspace.workspaceId,
    },
  ];
}

export function appendMetaEntries(graph: ResolvedGraph, cnosVersion?: string): ResolvedGraph {
  const nextEntries = new Map(graph.entries);

  for (const entry of buildMetaEntries(graph, cnosVersion)) {
    nextEntries.set(entry.key, {
      key: entry.key,
      value: entry.value,
      namespace: entry.namespace,
      winner: entry,
      overridden: [],
    } satisfies ResolvedEntry);
  }

  return {
    ...graph,
    entries: nextEntries,
  };
}
