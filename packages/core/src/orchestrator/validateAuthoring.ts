import path from 'node:path';
import type {
  AuthoringFile,
  AuthoringIO,
  AuthoringPolicy,
  AuthoringReport,
} from '../types/authoring.js';
import type { CnosPlugin } from '../types/plugin.js';
import type { LoadedManifest } from '../types/manifest.js';
import {
  AUTHORING_ROOT,
  AuthoringInputError,
  authoringLimit,
  memoryRoot,
} from '../authoring/memoryRoot.js';
import { inspectTree } from '../authoring/inspectTree.js';
import { parseManifestSource } from '../manifest/loadManifest.js';
import { createDerivedRuntimeSupport } from '../derive/runtime.js';
import { toServerProjection } from '../runtime/toServerProjection.js';
import { validateRuntime } from '../validation/validateRuntime.js';
import { resolveAuthoringGraph } from './resolveAuthoringGraph.js';
import { appendMetaEntries } from './metaEntries.js';

/** Canonical internal entry; plugins are trusted host dependencies, never candidate configuration. */
export async function validateAuthoringWithPlugins(
  files: readonly AuthoringFile[],
  policy: AuthoringPolicy,
  pluginsFor: (io: AuthoringIO) => CnosPlugin[],
  signal?: AbortSignal,
): Promise<AuthoringReport> {
  const report: AuthoringReport = {
    version: 1,
    semantic: 'not-evaluated',
    hostedPolicy: 'ineligible',
    secretDetection: 'not-guaranteed',
    filesInspected: 0,
    coverage: [],
    issues: [],
  };
  try {
    if (signal?.aborted) {
      report.issues.push({ code: 'cancelled' });
      return report;
    }
    const root = memoryRoot(files, policy);
    const combinations = authoringLimit(policy.maxCombinations, 256);
    const parsed = parseManifestSource(
      await root.io.readText(path.join(AUTHORING_ROOT, 'cnos.yml')),
      'cnos.yml',
    );
    const loaded: LoadedManifest = {
      ...parsed,
      manifestRoot: AUTHORING_ROOT,
      repoRoot: path.dirname(AUTHORING_ROOT),
      consumerRoot: path.dirname(AUTHORING_ROOT),
      manifestPath: path.join(AUTHORING_ROOT, 'cnos.yml'),
      rootResolution: { rootUri: AUTHORING_ROOT, protocol: 'local', remote: false, readOnly: true },
    };
    const inspection = await inspectTree(root.files, root.io, parsed.rawManifest, parsed.manifest);
    report.filesInspected = root.files.length;
    report.issues.push(...inspection.issues.slice(0, 128));
    if (!inspection.supported) return report;
    if (inspection.workspaces.length * inspection.profiles.length * 2 > combinations)
      throw new AuthoringInputError('limit');
    const plugins = pluginsFor(root.io);
    for (const workspace of inspection.workspaces) {
      for (const profile of inspection.profiles) {
        for (const usePrivate of [false, true]) {
          if (signal?.aborted) {
            report.issues.push({ code: 'cancelled' });
            return report;
          }
          let valid = false;
          try {
            const resolved = await resolveAuthoringGraph(
              loaded,
              undefined,
              {
                workspace,
                profile,
                usePrivate,
                plugins,
                processEnv: {},
                cliArgs: [],
              },
              root.io,
            );
            const graph = appendMetaEntries({
              ...resolved.promotedGraph,
              profileSource: resolved.activeProfile.source,
            });
            const summary = await validateRuntime({ manifest: parsed.manifest, graph, plugins });
            const derived = createDerivedRuntimeSupport(graph, parsed.manifest, new Map());
            const readBase = (key: string): unknown => graph.entries.get(key)?.value;
            // Reuse canonical projection/derivation code, but return only the sanitized report.
            toServerProjection(graph, parsed.manifest, '0.0.0-authoring', {
              read: (key) => derived.toConcreteValue(key, readBase, 'server'),
              isRuntimeDependent: derived.isRuntimeDependentKey,
              toServerFormula: derived.toServerFormula,
            });
            for (const key of parsed.manifest.public.promote)
              derived.toConcreteValue(key, readBase, 'public');
            valid = summary.valid;
          } catch {
            // Canonical errors can quote candidate values; no raw message/cause escapes.
            valid = false;
          }
          report.coverage.push({ workspace, profile, usePrivate, valid });
        }
      }
    }
    if (signal?.aborted) {
      report.issues.push({ code: 'cancelled' });
      return report;
    }
    report.semantic = report.coverage.every((item) => item.valid) ? 'valid' : 'invalid';
    if (report.semantic === 'invalid') report.issues.push({ code: 'semantic' });
    if (report.semantic === 'valid' && !report.issues.length) report.hostedPolicy = 'eligible';
  } catch (error) {
    report.issues.push({ code: error instanceof AuthoringInputError ? error.kind : 'input' });
  }
  return report;
}
