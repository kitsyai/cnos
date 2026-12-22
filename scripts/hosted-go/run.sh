#!/usr/bin/env bash
# Requires adjacent cnos, cnosc and kaa checkouts and disposable PG16 fixtures.
set -euo pipefail
[[ $(uname -s) == Linux && $EUID != 0 ]]
: "${KAA_TEST_PG_BIN:?}" "${CNOSC_TEST_PG_BIN:?}"
here=$(cd "$(dirname "$0")" && pwd)
base=$(cd "$here/../../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export GOWORK=off
node "$base/cnosc/validator/testdata/build-bundle.mjs" "$base/cnos" "$tmp"
node "$base/cnosc/validator/testdata/build-bundle.mjs" "$base/cnos" "$tmp" --projection
export CNOSC_TEST_AUTHORING_BUNDLE="$tmp/canonical-authoring.cjs"
export CNOSC_TEST_PROJECTION_BUNDLE="$tmp/canonical-projection.cjs"
for product in kaa cnosc; do
  dir="$base/$product/postgres"
  if [[ $product == kaa ]]; then dir="$base/kaa/internal/postgres"; fi
  python3 - "$dir" "$here" "$product" >"$tmp/overlay.json" <<'PY'
from pathlib import Path
import json,sys
dst,src,product=sys.argv[1:]
print(json.dumps({"Replace":{str(Path(dst)/("sdk_"+name+"_test.go")):str(Path(src)/(name+".go.txt")) for name in ("control",product)}}))
PY
  go -C "$dir" test -mod=readonly -p 1 -overlay="$tmp/overlay.json" -c -o "$tmp/$product" .
done
go -C "$base/cnos/packages/go" build -mod=readonly -p 1 -o "$tmp/check" "$here/main.go"
"$tmp/check" "$tmp" "$base"
