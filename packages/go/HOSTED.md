# Go clients for CNOSC and Kaa

Use `github.com/kitsyai/cnos/packages/go/hosted` directly for the two read contracts. Use the parent Go package for the usual CNOS `Read`, `Require`, `Value` and `Secret` methods. Both are in the same Go module. This dedicated profile requires the workload endpoints in [CNOSC #3](https://github.com/kitsyai/cnosc/pull/3) and [Kaa #2](https://github.com/kitsyai/kaa/pull/2). The SDK does not import either service.

## Connect a Go application

Give each client its own fixed HTTPS origin, tenant, collaboration workspace and workload token source. Origins have no trailing slash, path, query, credentials or fragment. Token functions return raw bearer tokens from a protected credential source. They run for each request and must respect context cancellation. Rotate by switching the token source before revoking the old credential. Never give the application an administrator token or root-export grant.

The Go SDK uses this **provisional selector syntax** for `Options.Root`.

```text
cnos://v1/<tenant>/<workspace>/<repository>@sha256:<64 lowercase hex digits>
```

The selector never chooses a network destination. The revision is the immutable revision digest from CNOSC. The workspace in this selector is the collaboration workspace. The separate `Options.Workspace` selects the authoring workspace within the verified tree. No branch, channel, latest version or discovered local root is used.

```go
import (
    "context"

    cnos "github.com/kitsyai/cnos/packages/go"
    "github.com/kitsyai/cnos/packages/go/hosted"
)

func connect(ctx context.Context, revision string,
    configToken, vaultToken func(context.Context) (string, error),
) (*cnos.Runtime, error) {
    cfg, err := hosted.NewConfig(hosted.Binding{
        Origin: "https://config.example", Tenant: "acme",
        Workspace: "platform", Token: configToken,
    })
    if err != nil { return nil, err }
    vault, err := hosted.NewVault("payments", hosted.Binding{
        Origin: "https://vault.example", Tenant: "acme",
        Workspace: "platform", Token: vaultToken,
    })
    if err != nil { return nil, err }
    return cnos.LoadHosted(ctx, cnos.Options{
        Root: "cnos://v1/acme/platform/checkout@" + revision,
        Workspace: "api", Profile: "prod",
        Hosted: &cnos.HostedOptions{
            Config: cfg,
            Vaults: map[string]*hosted.VaultClient{"payments": vault},
            Keys: []string{"value.server.port", "secret.app.token"},
        },
    })
}
```

After connecting, use `runtime.Require("value.server.port")` and `runtime.Secret("app.token")` or call `runtime.ReadContext(ctx, key)` with a deadline. Handle errors before using either result. Discard incomplete bootstrap state if any read fails. A successful preflight establishes configuration access and descriptor bindings only. Kaa decides payload access separately.

- `Load` and `Ready` also accept the explicit hosted options. Prefer an instance for independent lifetimes. A failed hosted `Ready` clears the default instead of continuing with previously loaded data.
- Initialization verifies the complete selection without hydrating secrets. Each subsequent read fetches the selected key again. A secret read hands the exact descriptor to Kaa with a fresh access ID. No result cache, redirect, environment proxy, automatic retry, alternate vault, local patch or ambient configuration participates.
- Values are strings, bools, int64 safe integers or present nulls. Secret reads through the runtime require UTF-8. Hosted reads expose no root, browser projection, dynamic vars, derived formulas or logging templates. Keys outside the selection fail closed. A runtime read never substitutes a default for an authorization failure.
- Only the explicit Go options consume this hosted selector. Local authoring discovery, Git roots and Node are separate paths. For an existing trusted local server projection, register `cnos.KaaVaultProvider(vaults, onAccess)` in `Options.SecretVaultProviders`. Give its Kaa descriptors explicit aliases and no fallback, mapping or auth material. This path uses local config and checks Kaa on each secret read.

## Direct reads and failure handling

`hosted.Selection(root, authoringWorkspace, profile, keys)` constructs a typed request for `cfg.ReadConfig(ctx, request)`. Its result contains exactly the requested qualified keys in `Values` and `SecretRefs`. To access bytes, pass an unchanged descriptor to `vault.ReadSecret(ctx, hosted.SecretRequest{Contract: hosted.SecretContract, Tenant: tenant, Workspace: workspace, AccessID: id, Secret: descriptor})`. Clear the returned slice after use. A separately granted secret can be read without contacting CNOSC.

Both clients expose `ReadJSON(ctx, raw)` for closed neutral JSON envelopes. Dispatch only the supported `config/cnos/v1` and `vault/secret/v1` contracts to their respective clients. Keep success bytes, including base64, out of logs, state, plans, browser output and public artifacts. References may be reviewed only in restricted state and private plans.

Use `hosted.NewAccessID()` once per intentional direct access. The runtime can report the generated ID to a private reconciliation sink through `HostedOptions.OnAccess`. Preserve it for an explicit retry of the same operation. Never automatically retry an uncertain operation or change IDs to escape a conflict. A fresh process may intentionally read again with a new ID. Prior attempts remain independent. `hosted.Uncertain` means that a dispatched access may have completed. `hosted.IntegrityFailure` can also follow a consumed access. Both require discarding the response. Only an authorized operator can reconcile the earlier attempt.

Calls use the shorter of the context deadline and 30 seconds. The clients use OS trust roots by default or a supplied private CA pool. Plain HTTP requires an explicit test flag and a numeric loopback address. The dedicated server remains responsible for live grants and trusted validator pins.

## Reproduce the two-service test

See [the Linux acceptance driver](../../scripts/hosted-go/README.md). It exercises both Go clients against the real dedicated handlers and disposable databases.

## Unattended deployments

With the renewable credential profile, keep the existing `Binding.Token`
callback. Read the raw token from the trusted service-specific file on
each call. A product-prefixed r1 deployment key triggers a single POST
to `/v1/workload/token` on the same trusted origin. The client sends the
deployment key only to this endpoint, with the usual tenant and workspace
headers and an empty JSON object. It caches only the 15-minute child
credential, scoped to this client instance, and refreshes on the first
read after 14 minutes or a key change. Reuse the client across requests.
A failed exchange aborts the read. A denial or an uncertain delivery is
never retried. Ordinary w1 tokens keep their existing behavior.

The workload operator must explicitly allow renewable issuance. Treat
the deployment key as valid until revoked, protect it as a long-lived
secret and rotate it independently of the child tokens. Grant checks,
expiry and revocation still apply on the service at every read.
