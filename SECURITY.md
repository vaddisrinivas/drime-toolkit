# Security Policy

## Supported versions

This project follows semantic versioning. Security fixes land on the latest `1.x`
release line. Older lines are not maintained.

| Version | Supported |
|---------|-----------|
| 1.x     | ✅        |
| < 1.0   | ❌        |

## Reporting a vulnerability

Please report security issues privately via GitHub's **"Report a vulnerability"**
(Security → Advisories) on this repository, rather than opening a public issue. Include
steps to reproduce and the impact you observed. We aim to acknowledge within a few days.

## How the toolkit handles your data

drime-toolkit talks to Drime's published public API on your behalf. A few properties are
worth knowing before you point it at a live account.

### API tokens

- The CLI/SDK/MCP server read your token from the `DRIME_API_TOKEN` (or `DRIME_TOKEN`)
  environment variable. It is sent only to the configured Drime API base
  (`https://app.drime.cloud/api/v1` by default) as a `Bearer` header.
- The token is **never** written to logs. Step logs describe the request
  (method + path), not credentials.
- For the Cloudflare Worker integration, the token is a Worker **secret** and stays
  server-side; visitors receive only a redirect to Drime's public share URL.
- Treat your token like a password. Scope it to the workspace you need, and rotate it if
  it may have leaked (app.drime.cloud → Settings → Developers).

### Destructive operations

- Every feature declares an effect: `read`, `write`, or `destructive`. The kernel applies
  a uniform **confirm gate** before any non-`read` op runs; the CLI prompts (unless you
  pass `--yes`), and MCP tools carry `readOnlyHint` / `destructiveHint` annotations so the
  MCP host can require its own confirmation.
- `trash` moves entries to Drime's trash (`deleteForever: false`) — it does **not**
  permanently delete.

### Recipes are config, not code

- A recipe cannot run arbitrary JavaScript. Steps are ops over a fixed library; the
  `when:` grammar is a closed set of comparisons (`== != > < >= <=`) and `{{template}}`
  lookups resolved against a scoped object — no `eval`, no property access beyond the
  provided scope.
- `foreach` loops are capped (100k iterations) to bound runaway recipes.

### Untrusted file content (viewers)

- The `.eml` viewer renders message **HTML inside a sandboxed `<iframe>` with scripts
  disabled**, so a malicious email cannot execute script or reach the surrounding page.
- All other view models (table/image/text/json/markdown) are escaped before insertion.

If you find a case where any of the above does not hold, that is a security bug — please
report it as above.
