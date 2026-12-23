# Contributing

drime-toolkit is **config-first**: a feature is a YAML recipe over a shared library of
typed ops. Most contributions are a new recipe — no surface code, no engine changes.

## Ground rules

- **Official API only.** Every feature must use Drime's published API
  (`spec/drime.openapi.yaml`). Don't add endpoints that aren't documented there.
- **No stubs.** A feature ships only when it actually runs. `npm test` fails the build
  if a recipe carries an unimplemented (`todo`) step, or if any step can't resolve a
  provider on `cli` and `daemon`. No placeholder providers for other hosts.
- **Keep surfaces generic.** The CLI, MCP server, web UI and browser extension are all
  generated from the one registry. Never special-case a feature inside a surface.

## Add a feature (a recipe)

1. Create `src/recipes/<group>.<name>.yaml` — see [docs/recipes.md](docs/recipes.md)
   for the full grammar.
2. If it needs logic no pipeline can express, add a `custom:` op in
   `src/custom-ops.ts` (or a shared verb in `src/ops.ts`) with providers for every host
   it can really run on.
3. `npm test` — the parity tests check that every surface exposes it, that every op it
   uses resolves on `cli` and `daemon`, and that on `browser`/`extension` it either
   resolves fully or does not run at all.
4. Open a PR. CI runs the same tests.

## Develop

```bash
npm install
npm test               # the parity + grammar + viewer tests
npm run cli            # list/run features locally
npm run ui             # generated web UI at http://127.0.0.1:8787
npm run mcp            # MCP stdio server (for Claude Desktop / any MCP client)
```

Set `DRIME_API_TOKEN` (create one at app.drime.cloud → Settings → Developers) to hit
the live API. Without it, commands that need Drime stop with an error; set
`DRIME_SIMULATE=1` to run with sample data.
