import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'tsup';
import { afterAll, beforeAll, expect, it } from 'vitest';

let output: string;
beforeAll(async () => {
  output = await mkdtemp(path.join(os.tmpdir(), 'cnos-var-imports-'));
  await writeFile(path.join(output, 'package.json'), '{"type":"module"}');
  await build({
    config: fileURLToPath(new URL('../tsup.config.ts', import.meta.url)),
    outDir: output,
    dts: false,
    silent: true,
  });
}, 30_000);
afterAll(async () => { if (output) await rm(output, { recursive: true, force: true }); });

it.each(['esm', 'cjs'])('imports the standalone %s bundle and preserves canonical execution', (format) => {
  const bundle = path.join(output, format === 'esm' ? 'index.js' : 'index.cjs');
  const load = format === 'esm'
    ? `import * as api from ${JSON.stringify(pathToFileURL(bundle).href)};`
    : `const api = require(${JSON.stringify(bundle)});`;
  const script = `${load}
    (async () => {
      const assert = ${format === 'esm' ? "(await import('node:assert/strict')).default" : "require('node:assert/strict')"};
      const options = {clock: () => '2026-09-17T00:00:00.000Z'};
      const engine = api.createVarEngine(api.memoryStore(), options);
      const input = {scope: 'flags.enabled', document: {enabled: true}};
      const canonical = await engine.createRevision(input);
      const staged = await api.stageVarCommand([], {operation:'createRevision', input}, options);
      assert.deepEqual(staged.result, canonical);
      const activation = {scope:input.scope,revision:canonical.revision,expectedGeneration:0};
      assert.deepEqual((await api.stageVarCommand(staged.events,{operation:'activate',input:activation},options)).result, await engine.activate(activation));
      assert.equal(engine.head(input.scope).values[input.scope].enabled, true);
      await assert.rejects(engine.createRevision({scope:'flags', document:{wrong:true}}),api.CnosVarValidationError);
      console.log('import-and-parity-passed');
    })().catch(() => {process.exitCode=1;});`;
  // A fresh Node process has no Vitest/tsup require shim. The temporary bundle
  // has no node_modules, proving private core/YAML remain bundled.
  const result = spawnSync(process.execPath, ['--input-type=' + (format === 'esm' ? 'module' : 'commonjs')], {
    input: script, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe('import-and-parity-passed');
});
