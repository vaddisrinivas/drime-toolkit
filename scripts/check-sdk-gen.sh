#!/usr/bin/env bash
# Verify src/sdk/schema.d.ts is freshly generated from the spec.
# Exits non-zero if the checked-in file differs from a fresh generation.
set -euo pipefail

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT

npx openapi-typescript spec/drime.openapi.yaml -o "$tmp" 2>/dev/null
if ! diff -q "$tmp" src/sdk/schema.d.ts >/dev/null 2>&1; then
  echo "FAIL: src/sdk/schema.d.ts is stale — run 'npm run sdk:gen' and commit."
  diff --unified=3 src/sdk/schema.d.ts "$tmp" | head -40
  exit 1
fi
echo "OK: sdk types are fresh."
