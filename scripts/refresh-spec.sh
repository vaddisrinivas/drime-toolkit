#!/usr/bin/env bash
# Replace the checked-in spec with Drime's published OpenAPI file, then re-lock it and regenerate types.
set -euo pipefail
cd "$(dirname "$0")/.."
url=https://docs.drime.cloud/openapi.yaml
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
curl -fsSL "$url" -o "$tmp"
[[ -s $tmp ]] && grep -q 'openapi:' "$tmp" || { echo "FAIL: $url is not an OpenAPI file." >&2; exit 1; }
{ echo "# GENERATED — do not edit by hand. Copied from $url"; cat "$tmp"; } > spec/drime.openapi.yaml
npm run spec:lock
npm run sdk:gen
