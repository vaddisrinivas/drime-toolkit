#!/usr/bin/env bash
# Spec must keep its generated header AND match the lock written when it was last replaced.
# The spec is generated, never hand-edited. After replacing it run: npm run spec:lock && npm run sdk:gen
set -euo pipefail
spec=spec/drime.openapi.yaml lock=spec/drime.openapi.yaml.sha256
[[ "$(head -1 $spec)" == "# GENERATED — do not edit by hand."* ]] || { echo "FAIL: $spec missing generated header."; exit 1; }
[[ -f $lock ]] || { echo "FAIL: $lock missing. Run: npm run spec:lock"; exit 1; }
if ! shasum -a 256 -c "$lock" >/dev/null 2>&1; then
  echo "FAIL: $spec differs from its lock — hand-edited? It is generated: after replacing it run 'npm run spec:lock' and 'npm run sdk:gen'."
  exit 1
fi
echo "OK: spec header intact and matches lock."
