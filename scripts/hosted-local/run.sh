#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
base=$(cd "$here/../../.." && pwd)
cd "$base/cnos"
if [[ $(uname -s) != Linux || $EUID == 0 ]]; then
  echo "Run on an isolated Linux development machine as a non-root user." >&2; exit 2
fi
case "$*" in ""|--check) ;; *) echo 'usage: pnpm hosted:local [--check]' >&2; exit 2;; esac
for tool in go node pnpm; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 2; }
done
pg=${CNOS_LOCAL_PG_BIN:-}
if [[ -z "$pg" ]]; then
  if command -v initdb >/dev/null; then pg=$(dirname "$(command -v initdb)")
  elif command -v pg_config >/dev/null; then pg=$(pg_config --bindir)
  fi
fi
if [[ $pg != /* || ! -x "$pg/initdb" || ! -x "$pg/pg_ctl" || ! -x "$pg/postgres" || $("$pg/postgres" --version) != *" 16."* ]]; then
  echo "Set CNOS_LOCAL_PG_BIN to an absolute PostgreSQL 16 bin directory." >&2; exit 2
fi
for product in kaa cnosc; do
  [[ -d "$base/$product/internal/workload" ]] || { echo "Missing adjacent $product workload checkout." >&2; exit 2; }
done
unset NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED
export GOWORK=off
tmp=$(mktemp -d /tmp/cnos-local.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
if [[ ! -x node_modules/.bin/tsup && ! -x packages/cnos/node_modules/.bin/tsup ]]; then
  pnpm install --frozen-lockfile
fi
echo 'Building the Node SDK, validator, projection worker and dedicated binaries...'
pnpm --filter @kitsy/cnos build >"$tmp/build.log" 2>&1 || { tail -20 "$tmp/build.log"; exit 1; }
node "$base/cnosc/validator/testdata/build-bundle.mjs" "$base/cnos" "$tmp" >/dev/null
node "$base/cnosc/validator/testdata/build-bundle.mjs" "$base/cnos" "$tmp" --projection >/dev/null
for product in kaa cnosc; do
  dir="$base/$product/postgres"
  if [[ $product == kaa ]]; then dir="$base/kaa/internal/postgres"; fi
  node -e 'const [,dst,src]=process.argv;console.log(JSON.stringify({Replace:{[dst]:src}}))' \
    "$dir/sdk_local_test.go" "$here/$product.go.txt" >"$tmp/overlay.json"
  go -C "$dir" test -mod=readonly -p 1 -overlay="$tmp/overlay.json" -c -o "$tmp/$product-db" .
  go -C "$base/$product" build -mod=readonly -p 1 -o "$tmp/$product" "./cmd/$product"
done
exec node "$here/start.mjs" "$tmp" "$pg" "$@"
