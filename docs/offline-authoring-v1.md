# Offline authoring library: V1a–V1d

Local review checkpoint, 2026-09-17. This implements the authorized library,
export and acceptance corpus only. It is not a hosted publication policy,
production validator attestation, worker sandbox or CNOSC service adapter.

## Entry and canonical ownership

`@kitsy/cnos/authoring` adds `validateAuthoring(files, policy?, signal?)`.
Each file has a slash-relative path and exact UTF-8 bytes in a `Uint8Array`.
Bytes are copied synchronously before asynchronous validation. No root is
materialized, discovered, fetched or rewritten. Caller limits can only tighten
the hard limits: 1,024 files, 8 MiB total, 512-character paths and 256 validation
combinations. Both private-disabled and private-enabled views count toward that
combination limit. Cancellation is cooperative, not a process termination bound.

The canonical manifest parser/normalizer, workspace/profile inheritance,
pipeline, resolver, schema application, promotion, derived-value support,
validators and server projection builder remain the implementation. The shared
`resolveAuthoringGraph` and metadata helper are also used by ordinary
`createCnos`. Filesystem/profile/workspace readers accept optional read-only IO;
their existing filesystem defaults remain unchanged. Ordinary creation still
hydrates secrets, constructs the runtime and starts its variable manager.

The public authoring entry supplies a fixed set of canonical filesystem/schema
plugins. The core factory-injection helper is a trusted composition seam, not
candidate-supplied extensibility. Authoring validation never calls `createCnos`,
constructs a runtime, resolves a vault, starts a var provider or returns projected
values. Var declarations use existing static validation only; no var revision,
activation, rollback, persistence or delivery code is added.

## Report and supported scope

`semantic` is `valid`, `invalid` or `not-evaluated`; `hostedPolicy` is independently
`eligible` or `ineligible`. Unsupported capabilities, input failure, exceeded
limits and cancellation cannot report successful validation. A failed combination
does not stop inspection of the other supported combinations. Coverage names the
authoring workspace, profile and private visibility; these are not SaaS tenant
identifiers. Authoring workspaces named `default`/`base` retain their meaning.

Workspace candidates include manifest items/default and workspace directories.
Profile candidates include the manifest default, profile definitions/parents and
profile/values/secrets overlays. Every resulting combination is resolved through
canonical code with explicit selection and empty environment/arguments. A custom
profile-selection order that could ignore this explicit selection is unsupported.

The initial policy accepts self-contained YAML/JSON roots, known filesystem
sources, inheritance, schema/coercion, derivations, public promotion and opaque
secret references. JSON assets use the existing `$file` interpretation relative
to the parent of the CNOS root: `.cnos/assets/data.json` can be in-root;
`../outside.json` is refused. Canonical bytes/paths are never silently rebased.
Comments and inactive files remain in the input and receive policy inspection.

Global/external roots, explicit ambient/custom loaders, custom resolvers or
validators, provider-specific auth config, custom sensitive namespaces,
profile `envFiles` activation and non-YAML/JSON formats are unsupported. Ordinary
runtime defaults may name ambient plugins; the offline entry never instantiates
them. Paths refuse traversal, absolute/drive paths, backslashes, Windows devices,
case collisions, file/directory collisions and `.git` content. Input file modes
and symbolic links are not part of this bytes-only API.

Policy inspection rejects inline secret leaves, known inline vault auth and
secret defaults, and raw var auth fields even when normalization would discard
them. It parses all supported files, including inactive/private trees, checks
cycles/depth and confines `$file` targets. This is deliberately **not universal
secret detection**: arbitrary values, comments, identifiers or schema text can
conceal secret material. `secretDetection` is always `not-guaranteed`. Eligibility
must never be upgraded to a production `references_only` attestation.

Reports contain safe issue codes and input file indexes, plus validated coverage
identifiers; they contain no raw exception messages, causes, candidate values,
projections, artifact identity, policy digest or publication authorization. At
most 128 inspection issues plus a terminal semantic/input/cancellation issue are
returned. The library still inspects the remaining input. YAML parsing, regexes
and synchronous canonical work can consume CPU before cooperative cancellation;
V2 must prove enforceable resource and IO isolation independently.

## Acceptance corpus and reproduction

`packages/core/test/authoring.test.ts` covers 28 cases, including unsafe inputs,
mutation after submission, bounds, cancellation, absence/null, coercion,
inheritance, promotion, derivations, raw auth, private override masking and
ordinary runtime hydration. Ambient capability spies assert no filesystem reads,
fetch, runtime construction or batch hydration in the offline path. Existing
`var-runtime-store.test.ts` continues to prove ordinary prefetch/startup failure,
fallback and live derivation behavior through shared orchestration.

The language-neutral `packages/core/test/fixtures/authoring-v1.json` includes a
standard inherited root from CNOSC's synthetic conformance fixture and the same
root with unclassified text files. The latter remains storable by CNOSC but is
ineligible for this restricted offline policy. No CNOSC import/export behavior
was changed to force eligibility.

Run focused tests and typecheck from the repository root. For an isolated local
build, run `pnpm exec tsup --config tsup.config.ts --out-dir .tmp/authoring-v1/bundle`
from `packages/cnos`, then from the root run:

```
node scripts/test-authoring-bundle.mjs packages/cnos/.tmp/authoring-v1/bundle
```

This preserves existing `dist`, resolves the package's existing `yaml` dependency
and exercises both ESM and CommonJS exports with the two corpus cases. Its
capability assertions are not containment evidence. No dependency, package
version, release artifact or publication is introduced.

Repository-wide results and toolchain limitations are recorded in the companion
checkpoint evidence report. CNOSC adapter integration, V2 worker packaging,
B1/B2/B3 variable work, A–E integration and protocol ratification remain separate
review gates. B1 may be reviewed independently later; B2 production execution
must satisfy V2 containment. `cnos://` and Kaa reference syntax remain provisional.
