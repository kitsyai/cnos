# Go hosted-read acceptance

Run from the CNOS checkout on Linux as a non-root user. Use the reconciled CNOS tree with frozen pnpm dependencies installed and adjacent sibling checkouts pinned to these review heads.

| Sibling | Commit |
| --- | --- |
| kaa | 097090e83ff8dcefd5ee1b66ef743d358a16134a |
| cnosc | b1fc332c973521b6fe88cb0d5ed1d495cf378f12 |

Use Go 1.26.1, Node 22.22.2 and PostgreSQL 16.15 binaries. Run in an isolated test window with no ambient PG variables or production credentials. Both ephemeral databases run during this test. No installed cluster, database URL, KMS account or external deployment is needed.

```sh
KAA_TEST_PG_BIN=/absolute/path/to/pg16/bin \
CNOSC_TEST_PG_BIN=/absolute/path/to/pg16/bin \
bash scripts/hosted-go/run.sh
```

The script builds the two canonical bundles from source and compiles test-only adapters with Go overlays. It leaves sibling sources untouched. Each service owns its database fixture, grants, loopback TLS listener and shutdown. Kaa uses synthetic material with the certification-only software KMS. Its newly issued version reference is inserted into the trusted CNOSC authoring fixture before import.

The driver passes credentials through private pipes to a separate application process with an empty environment. The app checks the authorized selection, rejects a mixed selection, resolves the exact descriptor, verifies a delivered access cannot replay, then exits. A second process checks startup access, overlapping Kaa credentials, live revocation and CNOSC membership disablement. The driver logs phase outcomes only. This test covers dedicated handler integration and excludes distributed serving, production KMS and released images.
