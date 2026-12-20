// Run after a local tsup build. No package publication or worker packaging.
import assert from 'node:assert/strict';
import process from 'node:process';
import console from 'node:console';
import { TextEncoder } from 'node:util';
import { readFile } from 'node:fs/promises';
import fs from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, '..');
const bundle = path.resolve(process.argv[2] ?? path.join(repo, 'packages/cnos/.tmp/authoring-v1/bundle'));
const corpus = JSON.parse(await readFile(path.join(repo, 'packages/core/test/fixtures/authoring-v1.json'), 'utf8'));
const require = createRequire(import.meta.url);
let forbiddenCalls = 0;
const forbidden = () => { forbiddenCalls++; throw new Error('unexpected ambient capability'); };
const originals = new Map(['readFile', 'access', 'readdir', 'writeFile'].map((key) => [key, fs[key]]));
const originalFetch = globalThis.fetch;
try {
  // Capability assertions, not an OS sandbox. Node's own module loading remains available.
  for (const key of originals.keys()) fs[key] = forbidden;
  syncBuiltinESMExports();
  globalThis.fetch = forbidden;
  for (const format of ['js', 'cjs']) {
    const entry = path.join(bundle, 'authoring', `index.${format}`);
    const module = format === 'js' ? await import(pathToFileURL(entry).href) : require(entry);
    assert.deepEqual(Object.keys(module), ['validateAuthoring']);
    for (const test of corpus.cases) {
      const input = Object.entries(test.tree).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }));
      const result = await module.validateAuthoring(input);
      assert.equal(result.semantic, test.semantic, `${format}: ${test.name}`);
      assert.equal(result.hostedPolicy, test.hostedPolicy);
      assert.equal(result.coverage.length, test.coverage);
      assert.equal(result.secretDetection, 'not-guaranteed');
      assert.equal('attestation' in result, false);
    }
    console.log(`${format}: ${corpus.cases.length} authoring corpus cases passed`);
  }
  assert.equal(forbiddenCalls, 0);
} finally {
  for (const [key, value] of originals) fs[key] = value;
  syncBuiltinESMExports();
  globalThis.fetch = originalFetch;
}
