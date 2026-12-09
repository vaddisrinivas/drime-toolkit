# drime-toolkit

An unofficial, **config-driven** community toolkit for [Drime Cloud](https://drime.cloud).

Features are defined once, in YAML. Every surface — **CLI, MCP server, web UI, browser
extension** — is *generated* from that one registry, so they always expose the same
capabilities. There is no per-feature code in any surface.

> Built strictly on Drime's **official, published API** (`spec/drime.openapi.yaml`).

## The idea: `surface = f(registry)`

```
recipes/*.yaml ──compile──▶ registry (Feature[]) ──▶ CLI
                                                 ├──▶ MCP tools
                                                 ├──▶ web UI (schema-driven forms)
                                                 └──▶ browser extension
```

A **feature** is a declarative recipe: input schema + a small step pipeline over a
library of typed **ops** (verbs like `list`, `upload`, `trash`, `fetch`, `ffmpeg`).
The kernel validates input, applies a uniform effects gate (read / write /
destructive), and runs the steps — picking the best **provider** per op for the
current host (native binary, in-browser wasm, or API). No arbitrary code runs from
a recipe.

### A recipe is just config

```yaml
id: storage.cleanup
summary: Trash empty folders under a path, then notify a summary
effects: destructive
needs: [api]
args:
  folder: { type: string, default: "/", desc: where to clean }
options:
  notify: { type: string, optional: true }
steps:
  - { op: walk, as: listing, with: { folder: "{{input.folder}}" } }
  - foreach: vars.listing.entries
    as: e
    do:
      - when: item.isEmpty
        do:
          - { op: trash, with: { id: "{{item.id}}", name: "{{item.name}}" } }
  - when: input.notify
    do:
      - { op: notify, with: { targets: "{{input.notify}}", msg: "cleanup done" } }
```

The step grammar covers the control flow real workflows need — parameterized ops,
`foreach` loops, `when` branches (with `== != > < >= <=` comparisons), `{{template}}`
resolution, and an early-return `stop` — without becoming a programming language.
Anything genuinely novel drops to a named **custom op** (`- custom: <name>`).

## Capability routing

Each op declares ordered providers; the kernel runs the first whose `supports(host)`
holds. So one `media.convert` definition transcodes via **real ffmpeg** on a CLI/daemon
and via **ffmpeg.wasm** in a browser — same recipe, same registry, different engine.

## Quick start

```bash
npm install

# run the parity + kernel tests
npm test

# list features / run one on the CLI
node src/run-cli.ts

# serve the generated web UI
npm run ui          # http://localhost:8787

# emit the registry + generated surfaces as artifacts (gitignored)
npm run generate
```

### Talking to live Drime

Read/write ops hit the real API when a client is present. Create a token at
**app.drime.cloud → Settings → Developers**:

```bash
export DRIME_API_TOKEN=…
```

Without a token the ops run in a simulated mode, so tests and demos work offline.

## Extending

The engine is extended by **composition**, not by editing it. Register additional ops
for a run:

```ts
import { run, builtinOps } from "./src/kernel.ts";
run(feature, input, { host: "cli", extraOps: myOps });
```

## Layout

```
src/
  kernel.ts        the one runtime (router + effects gate + step executor)
  compile.ts       YAML → Feature[] compiler (meta-schema validated)
  ops.ts           the typed verb library + their providers
  custom-ops.ts    escape-hatch ops for irreducible logic
  types.ts         Feature / NormStep / schema helpers
  registry.ts      compiles recipes/*.yaml into the registry
  surfaces/        cli · mcp · ui · extension — each a generic function of the registry
  sdk/             the Drime Cloud client (official endpoints; types generated from spec/)
  recipes/*.yaml   the features (config)
spec/drime.openapi.yaml   the official API the SDK types are generated from
```

## Status & maturity

**173 features**, every one exposed on all four surfaces (enforced by the parity test).
They come in two maturities, marked in each recipe file's header:

- **live** (~19) — real pipelines over implemented shared ops. Reads (`me`, `usage`, `list`,
  `walk`, `search`) and writes (`upload`, `trash`, `fetch`, `move`, `copy`, `star`, `restore`,
  `tag`, `mkdir`) run against Drime's official API when `DRIME_API_TOKEN` is set, and in a
  simulated mode otherwise. Includes composed workflows like `storage.archive-old`
  (walk → move old files), `files.copy-into` (search → copy), `files.tag-matching`,
  `storage.star-big`, `files.find`, `files.ls`, `storage.du`, `backup.push`.
- **scaffold** (~156) — schema + metadata are migrated and the feature is fully exposed on
  every surface, but its logic isn't ported to shared ops yet. Its single step is the `todo`
  op, which **says so honestly** (`implemented: false`) rather than pretending to work.

This is the thesis made literal: a feature is **config**; an implementation is a small amount
of shared-op code that lands incrementally. Porting a scaffold means replacing its `todo` step
with a pipeline over the shared ops — no new per-feature surface code, ever.

Every feature here is built strictly on Drime's **official published API**; nothing depends on
undocumented endpoints. Not affiliated with or endorsed by Drime.

## License

MIT
