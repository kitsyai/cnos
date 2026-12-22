import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: {
    resolve: ['@kitsy/cnos-core'],
  },
  // The standalone server must also load outside an installed package tree.
  noExternal: ['@kitsy/cnos-core', 'yaml'],
  // Bundled YAML is CommonJS and requires Node built-ins. Supply a module-local
  // require in ESM; keep the native CommonJS loader and canonical code unchanged.
  banner: ({ format }) => format === 'esm' ? {
    js: "import { createRequire as __cnosCreateRequire } from 'node:module'; const require = __cnosCreateRequire(import.meta.url);",
  } : undefined,
});
