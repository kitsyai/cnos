import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateAuthoring, type AuthoringFile } from '@kitsy/cnos/authoring';
import {
  createFilesystemSecretsPlugin,
  createFilesystemValuesPlugin,
} from '@kitsy/cnos-plugin-filesystem';
import { createBasicSchemaPlugin } from '@kitsy/cnos-plugin-basic-schema';
import { createCnos } from '../src/orchestrator/createCnos.js';
import * as runtimeModule from '../src/orchestrator/runtime.js';
import * as batchModule from '../src/secrets/batchResolve.js';
import { AUTHORING_ROOT, memoryRoot } from '../src/authoring/memoryRoot.js';
import { validateAuthoringWithPlugins } from '../src/orchestrator/validateAuthoring.js';
import type { ResolvedGraph } from '../src/types/core.js';

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof fs>()),
}));

const trees: string[] = [];
const manifest = 'version: 1\nproject: { name: offline-fixture }\n';
const files = (tree: Record<string, string>): AuthoringFile[] =>
  Object.entries(tree).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }));
const plain = (extra: Record<string, string> = {}): AuthoringFile[] =>
  files({ 'cnos.yml': manifest, 'values/app.yml': 'answer: 42\n', ...extra });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of trees.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('offline authoring acceptance', () => {
  it('accepts a flat root, copies bytes and returns only a validation report', async () => {
    const tree = plain();
    const pending = validateAuthoring(tree);
    tree[1]!.bytes.fill(0);
    const report = await pending;
    expect(report).toMatchObject({
      version: 1,
      semantic: 'valid',
      hostedPolicy: 'eligible',
      secretDetection: 'not-guaranteed',
      filesInspected: 2,
      issues: [],
    });
    expect(report.coverage).toHaveLength(2);
    expect(report.coverage.map((c) => c.usePrivate)).toEqual([false, true]);
    expect(JSON.stringify(report)).not.toContain('answer');
    expect(report).not.toHaveProperty('attestation');
  });

  it('has no ambient reads, runtime construction, secret hydration or provider startup', async () => {
    const forbidden = (): never => {
      throw new Error('AMBIENT-CANARY');
    };
    const reads = [
      vi.spyOn(fs, 'readFile').mockImplementation(forbidden),
      vi.spyOn(fs, 'access').mockImplementation(forbidden),
      vi.spyOn(fs, 'readdir').mockImplementation(forbidden),
    ];
    const runtime = vi.spyOn(runtimeModule, 'createRuntime').mockImplementation(forbidden);
    const hydrate = vi.spyOn(batchModule, 'batchResolveSecrets').mockImplementation(forbidden);
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(forbidden);
    vi.stubEnv('CNOS_PROFILE', 'ambient-profile');
    vi.stubEnv('CNOS_HOME', 'Z:/AMBIENT-CANARY');
    vi.stubEnv('SECRET_CANARY', 'AMBIENT-CANARY');
    const report = await validateAuthoring(
      plain({
        'cnos.yml':
          manifest +
          'vaults:\n  external: { provider: env, auth: { method: iam } }\nvarSources:\n  ops: { transport: http, url: "https://never.invalid" }\nvars:\n  flags: { source: ops, mode: ondemand }\n',
        'secrets/app.yml': 'token: { provider: env, ref: SECRET_CANARY }\n',
      }),
    );
    expect(report.semantic).toBe('valid');
    for (const spy of [...reads, runtime, hydrate, fetch]) expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(report)).not.toContain('AMBIENT-CANARY');
  });

  it.each([
    '../escape.yml',
    '/absolute.yml',
    'C:/root.yml',
    'a\\b.yml',
    'a/../b.yml',
    'a//b.yml',
    'CON.yml',
    '.git/config',
    'a. /b.yml',
  ])('refuses unsafe path %s', async (unsafe) => {
    expect((await validateAuthoring(plain({ [unsafe]: 'x: y' }))).hostedPolicy).toBe('ineligible');
  });

  it('refuses case collisions, file/directory ambiguity, invalid UTF-8 and outside reads', async () => {
    for (const tree of [
      plain({ 'CNOS.yml': manifest }),
      plain({ values: 'x: y' }),
      [...plain(), { path: 'bad.yml', bytes: new Uint8Array([255]) }],
    ]) {
      expect((await validateAuthoring(tree)).semantic).toBe('not-evaluated');
    }
    const root = memoryRoot(plain(), {});
    await expect(root.io.readText(path.resolve(AUTHORING_ROOT, '../escape.yml'))).rejects.toThrow();
    expect(
      (await validateAuthoring(plain({ 'values/app.yml': 'a: { $file: ../outside.json }' })))
        .hostedPolicy,
    ).toBe('ineligible');
  });

  it('supports in-root JSON assets without rebasing canonical $file paths', async () => {
    expect(
      (
        await validateAuthoring(
          plain({
            'values/app.yml': 'a: { $file: .cnos/assets/data.json }',
            'assets/data.json': '{"a":1}',
          }),
        )
      ).semantic,
    ).toBe('valid');
  });

  it('separates canonical semantics from inline-secret eligibility, including inactive/private trees', async () => {
    for (const secretPath of [
      'secrets/app.yml',
      'profiles/unused/secrets/app.yml',
      '.private/secrets/app.yml',
    ]) {
      const report = await validateAuthoring(
        plain({ [secretPath]: 'token: SYNTHETIC-SECRET-CANARY' }),
      );
      expect(report.semantic).toBe('valid');
      expect(report.hostedPolicy).toBe('ineligible');
      expect(report.issues).toContainEqual(expect.objectContaining({ code: 'inline-secret' }));
      expect(JSON.stringify(report)).not.toContain('SYNTHETIC-SECRET-CANARY');
    }
    const ref = await validateAuthoring(
      plain({ 'secrets/app.yml': 'token: { provider: kaa, ref: "opaque-unratified-reference" }' }),
    );
    expect(ref.hostedPolicy).toBe('eligible');
  });

  it('refuses custom activated secret paths outside the hosted scanner', async () => {
    for (const layer of ['./protected/prod', 'secrets/../protected/prod', 'protected\\prod']) {
      const report = await validateAuthoring(
        plain({
          'profiles/prod.yml': JSON.stringify({ activate: { secrets: [layer] } }),
          'protected/prod/db.yml': 'token: SYNTHETIC-CANARY',
        }),
      );
      expect(report.hostedPolicy).toBe('ineligible');
      expect(JSON.stringify(report)).not.toContain('SYNTHETIC-CANARY');
    }
    const safe = await validateAuthoring(
      plain({ 'profiles/prod.yml': 'activate: { secrets: [prod, ./secrets/shared] }' }),
    );
    expect(safe.hostedPolicy).toBe('eligible');
  });

  it('does not claim universal secret detection for arbitrary value strings', async () => {
    const report = await validateAuthoring(
      plain({ 'values/app.yml': 'text: SYNTHETIC-SECRET-CANARY' }),
    );
    expect(report.hostedPolicy).toBe('eligible');
    expect(report.secretDetection).toBe('not-guaranteed');
    expect(JSON.stringify(report)).not.toContain('SYNTHETIC-SECRET-CANARY');
  });

  it('inspects raw auth and secret defaults even when normalization discards fields', async () => {
    for (const suffix of [
      'varSources: { ops: { transport: http, url: "https://unused.invalid", auth: { bearer: 123456 } } }',
      'varSources: { ops: { transport: http, url: "https://unused.invalid", verify: "CANARY" } }',
      'vaults: { remote: { provider: kaa, auth: { method: token, token: "CANARY" } } }',
      'schema: { secret.token: { default: "CANARY" } }',
    ]) {
      const report = await validateAuthoring(plain({ 'cnos.yml': manifest + suffix }));
      expect(report.hostedPolicy).toBe('ineligible');
      expect(JSON.stringify(report)).not.toContain('CANARY');
    }
  });

  it('validates runtime-dependent formulas and var declarations without fetching snapshots', async () => {
    const source =
      manifest +
      'varSources: { ops: { transport: http, url: "https://unused.invalid", auth: { bearer: secret.ops.token } } }\nvars: { flags: { source: ops, mode: prefetch } }\nschema: { var.flags.enabled: { type: boolean, required: true } }\n';
    const extra = {
      'cnos.yml': source,
      'values/app.yml':
        'decision: { $derive: "${var.flags.enabled}" }\nport: { $derive: "${process.env.PORT}" }',
    };
    expect((await validateAuthoring(plain(extra))).semantic).toBe('valid');
    expect(
      (
        await validateAuthoring(
          plain({ ...extra, 'cnos.yml': source + 'public: { promote: [value.decision] }' }),
        )
      ).semantic,
    ).toBe('invalid');
    expect(
      (
        await validateAuthoring(
          plain({ 'cnos.yml': source + 'vars: { bad: { source: missing } }' }),
        )
      ).hostedPolicy,
    ).toBe('ineligible');
  });

  it.each([
    { 'cnos.yml': manifest + 'plugins: { loaders: [process-env] }' },
    {
      'cnos.yml':
        manifest +
        'vaults: { default: { provider: env, auth: { method: iam } } }\nworkspaces: { global: { enabled: true, root: /outside } }',
    },
    { 'cnos.yml': manifest + 'sources: { filesystem-values: { root: ../outside } }' },
    { 'cnos.yml': manifest + 'profiles: { resolveFrom: [default] }' },
    { 'profiles/local.yml': 'activate: { envFiles: [.env] }' },
    { '.env': 'TOKEN=CANARY' },
    { 'notes.txt': 'unclassified content' },
  ])('refuses unsupported ambient or unclassified configuration %#', async (extra) => {
    const report = await validateAuthoring(plain(extra));
    expect(report.semantic).toBe('not-evaluated');
    expect(report.hostedPolicy).toBe('ineligible');
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'unsupported' }));
  });

  it('bounds input and complete coverage rather than accepting a partial result', async () => {
    for (const policy of [
      { maxBytes: 1 },
      { maxFiles: 1 },
      { maxCombinations: 1 },
      { maxFiles: 1025 },
    ]) {
      expect((await validateAuthoring(plain(), policy)).hostedPolicy).toBe('ineligible');
    }
    const controller = new AbortController();
    controller.abort();
    expect((await validateAuthoring(plain(), {}, controller.signal)).issues).toEqual([
      { code: 'cancelled' },
    ]);
    const late = new AbortController();
    const report = await validateAuthoringWithPlugins(
      plain(),
      {},
      (io) => [
        createFilesystemValuesPlugin(io),
        {
          id: 'cancel-test',
          kind: 'validator',
          async validate() {
            late.abort();
            return { pluginId: 'cancel-test', valid: true, issues: [] };
          },
        },
      ],
      late.signal,
    );
    expect(report.semantic).toBe('not-evaluated');
    expect(report.hostedPolicy).toBe('ineligible');
  });

  it('sanitizes malformed YAML and canonical schema/derivation failures', async () => {
    for (const extra of [
      { 'values/app.yml': 'x: [CANARY' },
      {
        'cnos.yml': manifest + 'schema: { value.answer: { type: number } }',
        'values/app.yml': 'answer: CANARY',
      },
      { 'values/app.yml': 'answer: { $derive: "${value.missing}" }' },
      { 'profiles/local.yml': 'extends: [other]', 'profiles/other.yml': 'extends: [local]' },
      {
        'cnos.yml': manifest + 'public: { promote: [secret.token] }',
        'secrets/app.yml': 'token: { ref: opaque }',
      },
    ]) {
      const report = await validateAuthoring(plain(extra));
      expect(report.hostedPolicy).toBe('ineligible');
      expect(JSON.stringify(report)).not.toContain('CANARY');
    }
  });

  it('checks private-disabled coverage so private overrides cannot mask invalid base values', async () => {
    const report = await validateAuthoring(
      plain({
        'cnos.yml': manifest + 'schema: { value.answer: { type: number } }',
        'values/app.yml': 'answer: invalid',
        '.private/values/app.yml': 'answer: 42',
      }),
    );
    expect(report.semantic).toBe('invalid');
    expect(report.coverage).toEqual([
      expect.objectContaining({ usePrivate: false, valid: false }),
      expect.objectContaining({ usePrivate: true, valid: true }),
    ]);
  });

  it('matches ordinary runtime inheritance, coercion, derivation, promotion and opaque projections', async () => {
    const tree = files({
      'cnos.yml':
        manifest +
        'vaults: { default: { provider: env, auth: { method: iam } } }\nworkspaces:\n  default: api\n  items:\n    base: {}\n    api: { extends: [base] }\nprofiles: { default: prod }\nschema:\n  value.port: { type: number }\n  value.fallback: { default: false }\npublic: { promote: [value.origin] }\n',
      'workspaces/base/profiles/local.yml':
        'activate: { values: [values/local], secrets: [secrets/local] }',
      'workspaces/base/profiles/prod.yml': 'extends: [local]\nactivate: { values: [values/prod] }',
      'workspaces/base/values/local/app.yml':
        'host: example.invalid\nport: "80"\norigin: { $derive: "https://${value.host}:${value.port}" }\nempty: ""\nnil: null\nlabel: "किट्सी"',
      'workspaces/api/values/prod/app.yml': 'port: "443"',
      'workspaces/base/secrets/local/app.yml': 'token: { provider: env, ref: SYNTHETIC_TOKEN }',
    });
    const report = await validateAuthoring(tree);
    expect(report.semantic).toBe('valid');
    expect(report.coverage).toHaveLength(8);
    const offlineGraphs: Array<Array<[string, unknown]>> = [];
    const inspected = await validateAuthoringWithPlugins(tree, {}, (io) => [
      createFilesystemValuesPlugin(io),
      createFilesystemSecretsPlugin(io),
      createBasicSchemaPlugin(),
      {
        id: 'test-graph-parity',
        kind: 'validator',
        async validate(graph: ResolvedGraph) {
          if (graph.workspace.workspaceId === 'api' && graph.profile === 'prod') {
            offlineGraphs.push(
              [...graph.entries]
                .filter(([key]) => !key.startsWith('meta.'))
                .map(([key, entry]) => [key, entry.value]),
            );
          }
          return { pluginId: 'test-graph-parity', valid: true, issues: [] };
        },
      },
    ]);
    expect(inspected.semantic).toBe('valid');
    expect(offlineGraphs).toHaveLength(2);
    const root = await mkdtemp(path.join(os.tmpdir(), 'cnos-authoring-regression-'));
    trees.push(root);
    for (const file of tree) {
      const target = path.join(root, '.cnos', file.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.bytes);
    }
    const hydrate = vi.spyOn(batchModule, 'batchResolveSecrets');
    const runtime = await createCnos({
      root: path.join(root, '.cnos'),
      workspace: 'api',
      profile: 'prod',
      plugins: [
        createFilesystemValuesPlugin(),
        createFilesystemSecretsPlugin(),
        createBasicSchemaPlugin(),
      ],
      processEnv: { SYNTHETIC_TOKEN: 'test-only-plaintext' },
      secretVaultProviders: [
        {
          provider: 'env',
          create(vaultId, definition) {
            return {
              vaultId,
              definition,
              async authenticate() {},
              isAuthenticated() {
                return true;
              },
              async batchGet(refs) {
                return new Map(refs.map((ref) => [ref, 'test-only-plaintext']));
              },
              async get() {
                return 'test-only-plaintext';
              },
              async set() {
                throw new Error('read-only test');
              },
              async delete() {
                throw new Error('read-only test');
              },
              async list() {
                return [];
              },
            };
          },
        },
      ],
    });
    expect(hydrate).toHaveBeenCalledOnce();
    const ordinaryGraph = [...runtime.graph.entries]
      .filter(([key]) => !key.startsWith('meta.'))
      .map(([key, entry]) => [key, entry.value]);
    for (const offlineGraph of offlineGraphs) expect(offlineGraph).toEqual(ordinaryGraph);
    expect(runtime.value('port')).toBe(443);
    expect(runtime.value('origin')).toBe('https://example.invalid:443');
    expect(runtime.value('empty')).toBe('');
    expect(runtime.value('nil')).toBeNull();
    expect(runtime.value('fallback')).toBe(false);
    expect(runtime.value('label')).toBe('किट्सी');
    expect(runtime.value('missing')).toBeUndefined();
    expect(runtime.secret('token')).toBe('test-only-plaintext');
    expect(JSON.stringify(runtime.toServerProjection())).not.toContain('test-only-plaintext');
    expect(runtime.toPublicEnv()).toBeDefined();
  });
});
