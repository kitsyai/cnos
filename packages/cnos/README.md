# @kitsy/cnos

Developer-friendly CNOS runtime assembly. It bundles the core engine plus the official built-in plugins, exposes the default singleton runtime at `@kitsy/cnos`, and provides explicit creation/configuration helpers under `@kitsy/cnos/configure`.

Current runtime surface includes:
- `@kitsy/cnos/hosted` for async server-only config and Kaa secret reads
- `@kitsy/cnos` singleton with `cnos(key)` and `ready()`
- `@kitsy/cnos/configure` with `createCnos()`
- `@kitsy/cnos/browser` for promoted `public.*` reads in browser code
- `@kitsy/cnos/build` with `resolveBrowserData()`
- `read`, `require`, `readOr`
- `value`, `secret`, `meta`
- `inspect`
- `toObject`, `toNamespace`
- `toEnv`, `toPublicEnv`

CLI-oriented storage/export rules to be aware of:
- user-defined values and secrets remain private by default
- public/browser exposure comes from `public.promote`
- shell env export comes from explicit `envMapping.explicit`
- local secret material lives outside the repo in encrypted vault storage under `~/.cnos/secrets`

Use `@kitsy/cnos-vite` for Vite projects, `@kitsy/cnos-next` for Next.js projects, and `@kitsy/cnos-webpack` for webpack/static bundles when you want CNOS public values projected into framework-native env surfaces and embedded for `@kitsy/cnos/browser`.

## Hosted Node reads

Use the Node-only entry point with explicit workload bindings. Unlike the synchronous singleton, each read is asynchronous and checks live permissions. The hosted instance does not initialize the singleton, discover local roots, read environment overrides, cache results or expose browser or logging methods.

```ts
import {
  createConfigClient,
  createHostedCnos,
  createKaaVault,
} from '@kitsy/cnos/hosted';

async function connect(
  revision: string,
  configToken: (signal: AbortSignal) => Promise<string>,
  vaultToken: (signal: AbortSignal) => Promise<string>,
) {
  const scope = { tenant: 'acme', workspace: 'platform' };
  return createHostedCnos({
    root: 'cnos://v1/acme/platform/checkout@' + revision,
    workspace: 'api',
    profile: 'prod',
    keys: ['value.server.port', 'secret.app.token'],
    config: createConfigClient({
      ...scope, origin: 'https://config.example', token: configToken,
    }),
    vaults: {
      payments: createKaaVault('payments', {
        ...scope, origin: 'https://vault.example', token: vaultToken,
      }),
    },
  });
}
```

Use `await runtime.value('server.port')` and `await runtime.secret('app.token')` on the returned instance. The qualified equivalents are `await runtime.read('value.server.port')` and `await runtime.require('secret.app.token')`. A missing or unauthorized read rejects with a fixed `HostedError.code`. Present null values remain null. Discard incomplete startup results on failure.

The provisional Go and Node selector uses `cnos://v1/<tenant>/<collaboration workspace>/<repository>@sha256:<64 lowercase hex digits>`. The authoring workspace and profile are separate fields. Only deployment bindings choose the origins. Supply canonical HTTPS origins with no trailing slash, optional private PEM trust roots through `ca`, and distinct raw workload token callbacks. The clients consult those callbacks for each request and use the earlier of a supplied abort signal and a 30-second timeout per service call. Use the second argument to `createHostedCnos` or any runtime read for cancellation. Plain HTTP is an explicit synthetic loopback exception.

Initialization verifies all requested keys and vault bindings without unwrapping. Each secret read resolves its descriptor through CNOSC and then checks Kaa independently. There is no cross-service transaction. A separately authorized caller can use the Kaa client directly. Use `pinnedSelection` with `config.readConfig` for batches and `vault.readSecret` for bytes. Clear returned buffers after use. `vault.readText` and the runtime require valid UTF-8. Each client also exposes `readJSON(bytes, signal?)` for its own neutral contract, `config/cnos/v1` or `vault/secret/v1`. It returns JSON bytes representing exactly one success or failure.

Use `newAccessID()` for each intentional direct access. An optional private `onAccess(id)` hook on the runtime can record the ID before dispatch. Preserve it for any explicit retry of the same operation. A new process may intentionally read again with a fresh ID. It cannot settle an earlier uncertain attempt. Never auto-retry a lost response, `external_effect_uncertain`, `integrity_failure` or a conflict. Escalate ambiguous operations for authorized reconciliation. Credentials and secret bytes including base64 must stay out of logs, plans and public outputs. Keep selectors in private, access-controlled state only.

In the CNOS source checkout, `pnpm hosted:local` starts the [Linux developer setup](../../scripts/hosted-local/README.md). The [example](examples/hosted.mjs) uses its private workload file.
