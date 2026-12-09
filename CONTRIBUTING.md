# Contributing

drime-toolkit is **config-first**: a feature is a YAML recipe over a shared library of
typed ops. Most contributions are a new recipe — no surface code, no engine changes.

## Ground rules

- **Official API only.** Every feature must use Drime's published API
  (`spec/drime.openapi.yaml`). Don't add endpoints that aren't documented there.
- **No stubs.** A feature ships only when it actually runs. `npm test` fails the build
  if a recipe carries an unimplemented (`todo`) step, or if any step can't resolve a
  provider on every host.
- **Keep surfaces generic.** The CLI, MCP server, web UI and browser extension are all
  generated from the one registry. Never special-case a feature inside a surface.

## Add a feature (a recipe)

1. Create `src/recipes/<group>.<name>.yaml` — see [docs/recipes.md](docs/recipes.md)
   for the full grammar.
2. If it needs logic no pipeline can express, add a `custom:` op in
   `src/custom-ops.ts` (or a shared verb in `src/ops.ts`) with providers for every host
   it should run on.
3. `npm test` — the parity tests check that every surface exposes it and that every op
   it uses resolves on `cli`, `daemon`, `browser` and `extension`.
4. Open a PR. CI runs the same tests.

## Develop

```bash
npm install
npm test               # the parity + grammar + viewer tests
npm run cli            # list/run features locally
npm run ui             # generated web UI at http://localhost:8787
npm run mcp            # MCP stdio server (for Claude Desktop / any MCP client)
```

Set `DRIME_API_TOKEN` (create one at app.drime.cloud → Settings → Developers) to hit
the live API; without it, ops run in a simulated mode so tests and demos work offline.
