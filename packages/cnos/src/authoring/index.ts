import { validateAuthoringWithPlugins } from '@kitsy/cnos-core';
import type { AuthoringFile, AuthoringPolicy, AuthoringReport } from '@kitsy/cnos-core';
import {
  createFilesystemSecretsPlugin,
  createFilesystemValuesPlugin,
} from '@kitsy/cnos-plugin-filesystem';
import { createBasicSchemaPlugin } from '@kitsy/cnos-plugin-basic-schema';

export type {
  AuthoringFile,
  AuthoringPolicy,
  AuthoringReport,
  AuthoringIssue,
} from '@kitsy/cnos-core';

/** Validate exact authoring bytes without runtime creation, hydration, var startup or host discovery.
 * Eligibility is the bounded library policy result, not permission to publish or an attestation.
 * Cooperative cancellation and read-only IO do not constitute an OS sandbox.
 */
export function validateAuthoring(
  files: readonly AuthoringFile[],
  policy: AuthoringPolicy = {},
  signal?: AbortSignal,
): Promise<AuthoringReport> {
  return validateAuthoringWithPlugins(
    files,
    policy,
    (io) => [
      createFilesystemValuesPlugin(io),
      createFilesystemSecretsPlugin(io),
      createBasicSchemaPlugin(),
    ],
    signal,
  );
}
