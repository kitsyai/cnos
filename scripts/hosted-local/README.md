# One-command local CNOSC and Kaa

From the root of the CNOS checkout on an isolated Linux development machine, run

```sh
pnpm hosted:local
```

This starts both dedicated service binaries on ephemeral IPv4 loopback ports. It builds the Node SDK and the two canonical bundles, starts separate disposable PostgreSQL clusters and provisions a synthetic repository, version, operator and scoped workload for each service. A Node application checks the configured port and reads the synthetic secret without printing it. Leave the command running to point another application at these services. Press Ctrl+C to stop and remove the session. Each run starts fresh.

## Prerequisites

- A non-root account with adjacent checkouts named `cnos`, `cnosc` and `kaa`. The tested service heads are [CNOSC b1fc332](https://github.com/kitsyai/cnosc/pull/3) and [Kaa 097090e](https://github.com/kitsyai/kaa/pull/2). No merge or image release is required.
- Go 1.26, Node 22.22.2, pnpm 10.13.1 and PostgreSQL 16 binaries including initdb, postgres and pg_ctl. Set `CNOS_LOCAL_PG_BIN` to the absolute bin directory if it is unavailable through PATH or pg_config.
- Access to locked dependencies on first use. The launcher installs the frozen Node workspace if the build tool is absent. Use `pnpm install --frozen-lockfile` to refresh an existing install after dependency changes. Go builds use the sibling checkout modules read-only.

## Connect and verify

The output shows both origins, a private workload file path and a command to rerun the [example](../../packages/cnos/examples/hosted.mjs). The file holds a pinned selector and the two scoped workload bindings. It is written atomically with mode 0600. Do not print, copy into Git or publish it. The example reloads the token on each read. The launcher replaces tokens after 45 minutes and revokes the previous pair. Other applications should reread tokens too. A new session has new ports, keys and revision.

The fixture uses tenant `tenant-a`, collaboration workspace `workspace-a`, repository `example`, authoring workspace `api`, profile `prod` and vault alias `fixture`. It grants only `value.server.port`, `secret.app.token` and the exact referenced Kaa version. See [Node SDK usage](../../packages/cnos/README.md#hosted-node-reads).

For a finite acceptance run, use

```sh
pnpm hosted:local --check
```

This also exercises mixed selections, descriptor identity, ESM and CommonJS, replay refusal, a fresh application process, overlapping credentials, live revocation and membership disablement. It stops the services and databases on exit.

## Isolation boundary

Use synthetic material only. The command uses the certification software KMS, loopback HTTP and the products' test-only PostgreSQL provisioning helpers via Go build overlays. The clusters use local trust authentication. Run only on a private host without untrusted local users. No installed database, Docker daemon, production credentials, real KMS, release or external network listener is required. The binaries receive explicit bindings and no inherited database settings. The parent keeps operator credentials separate from workload files. This setup provides no persistent data, shared-host security or production certificate. Allow normal shutdown to finish. Forced termination can leave temporary data.
