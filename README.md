# drime-toolkit

[![CI](https://github.com/vaddisrinivas/drime-toolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/vaddisrinivas/drime-toolkit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An independent, **config-driven** toolkit for [Drime Cloud](https://drime.cloud) — one YAML
registry, every surface generated from it.

Drime ships a REST API but no SDK, CLI or integrations. This gives you all of them from
**one source**: features are defined once in YAML, and every surface — **CLI, MCP server,
web UI, browser extension** — is *generated* from that one registry. Add a feature as a
recipe and it shows up, runnable, on all four. There is no per-feature code in any surface.
Everything uses Drime's **published public API** (`spec/drime.openapi.yaml`).

## Quick start — three real workflows

```bash
npm i -g github:vaddisrinivas/drime-toolkit
export DRIME_API_TOKEN=…        # app.drime.cloud → Settings → Developers

# 1. Ship a build artifact and get a public link (great in CI)
drime files release ./app.zip

# 2. Clean up: trash every empty folder under a path
drime storage trash-empty /

# 3. Read an .eml as an email — headers, body, attachments — without downloading
drime view email 488163222
```

Drive the same features from Claude Desktop with `drime mcp`, from a form in the web UI
with `drime ui`, or from a browser popup via the extension. Without a token, every op runs
in a **simulated** mode so you can try it offline.

## What you get

- **A CLI** — `drime files release ./app.zip`, `drime storage trash-empty`, scripting, cron.
- **An MCP server** — drive your Drive from Claude Desktop or any MCP client (`drime mcp`).
- **A web UI** — schema-driven forms for every feature, generated from the registry.
- **A browser extension** — the same features in a popup, including **file viewers**
  (open an `.eml` as a readable email, a CSV as a table, an image inline — no download).
- **A typed SDK** — `createDrime()`, runtime-neutral (Node, browser, extension, Workers).
- **A GitHub Action** and a **Cloudflare Worker** (see [Integrations](#integrations)).

## Surfaces & status

All surfaces are generated from the same registry, but they differ in how polished the
shell around them is today:

| Surface | Entry | Status |
|---|---|---|
| CLI | `drime` | **stable** |
| SDK | `createDrime()` | **stable** |
| MCP server | `drime mcp` | **stable** |
| GitHub Action | `uses: vaddisrinivas/drime-toolkit@v1` | **stable** |
| Web UI | `drime ui` | beta |
| Cloudflare Worker | `integrations/cloudflare` | beta |
| Browser extension | `npm run generate` → load unpacked | experimental |

## The idea: `surface = f(registry)`

```
recipes/*.yaml ──compile──▶ registry (Feature[]) ──▶ CLI
                                                 ├──▶ MCP tools
                                                 ├──▶ web UI (schema-driven forms)
                                                 └──▶ browser extension
```

A **feature** is a declarative recipe: an input schema plus a small step pipeline over a
library of typed **ops** (verbs like `list`, `upload`, `trash`, `fetch`, `sharelink`,
`render`). The kernel validates input, applies a uniform effects gate (read / write /
destructive), and runs the steps — picking the best **provider** per op for the current
host (native binary, in-browser wasm, or API). No arbitrary code runs from a recipe.

### A recipe is just config

```yaml
id: storage.cleanup
summary: Trash empty folders under a path, then notify a summary
effects: destructive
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
`foreach` loops, `when` branches (`==` `>` `<` + truthiness), `{{template}}` resolution, and an
early-return `stop` — without becoming a programming language. Anything genuinely novel
drops to a named **custom op** (`- custom: <name>`). Full grammar: [docs/recipes.md](docs/recipes.md).

## Capability routing

Each op declares ordered providers; the kernel runs the first whose `supports(host)` holds.
So one `media.convert` definition transcodes via **real ffmpeg** on a CLI/daemon and via
**ffmpeg.wasm** in a browser — same recipe, same registry, different engine. Install only
the browser extension and every feature still resolves (the API/wasm providers take over).

## Install

GitHub-first — no npm registry required. Everything installs straight from the repo.

```bash
# global CLI (also gives `drime mcp`); the prepare script builds on install
npm i -g github:vaddisrinivas/drime-toolkit
drime                              # list features
drime files release ./app.zip     # upload + get a public link

# or run once, without installing
npx -y github:vaddisrinivas/drime-toolkit files ls /
```

As a dependency in your own project:

```jsonc
{ "dependencies": { "drime-toolkit": "github:vaddisrinivas/drime-toolkit" } }
```

> Publishing to npm and the Chrome Web Store are optional conveniences, not
> requirements — the CLI, MCP server, GitHub Action, SDK and extension all install
> from GitHub. npm would add the short name `npx drime-toolkit` and prebuilt installs;
> the Web Store would add one-click extension install + auto-update.

## From source (develop)

The installed package runs on **Node 20+** (it ships transpiled `dist/`). Developing from
source runs TypeScript directly via Node's type stripping, which needs **Node 23.6+**.

```bash
git clone https://github.com/vaddisrinivas/drime-toolkit && cd drime-toolkit
npm install        # builds dist/ via the prepare script
npm test           # parity + grammar + viewer tests

npm run cli        # list / run features on the CLI
npm run ui         # web UI at http://localhost:8787
npm run mcp        # MCP stdio server
npm run generate   # emit the UI + unpacked extension under ./generated/
```

### Talking to live Drime

Read/write ops hit the real API when a token is present. Create one at
**app.drime.cloud → Settings → Developers**:

```bash
export DRIME_API_TOKEN=…
```

Without a token the ops run in a simulated mode, so tests and demos work offline.

## Integrations

### GitHub Action — upload a release and get a share link

```yaml
- name: Upload to Drime
  id: drime
  uses: vaddisrinivas/drime-toolkit@v1
  with:
    token: ${{ secrets.DRIME_API_TOKEN }}
    path: dist/app.zip
# ${{ steps.drime.outputs.url }} is the public link
```

Full workflow: [examples/release-to-drime.yml](examples/release-to-drime.yml).

### MCP — use Drime from Claude Desktop

Add to your MCP client config (no install needed — `npx` fetches from GitHub):

```json
{
  "mcpServers": {
    "drime": {
      "command": "npx",
      "args": ["-y", "github:vaddisrinivas/drime-toolkit", "mcp"],
      "env": { "DRIME_API_TOKEN": "your-token" }
    }
  }
}
```

After a global install (`npm i -g github:vaddisrinivas/drime-toolkit`) you can use
`"command": "drime", "args": ["mcp"]` instead. Every feature becomes a tool, with
read/destructive annotations derived from its effects.

### Cloudflare Worker — share links on your own domain

`https://files.example.com/s/<entryId>` → 302 to the file's public Drime link, created on
demand, token kept server-side. See [integrations/cloudflare](integrations/cloudflare).

### File viewers (browser extension)

`view.*` features fetch a file and render it in a panel instead of downloading it:
`view.email` (an `.eml` as headers + body + attachments, HTML in a sandboxed frame),
`view.csv` (a table), `view.image` (inline), `view.markdown`, and `view.file` (auto-detect).

Install the extension from GitHub — no Web Store needed:

```bash
git clone https://github.com/vaddisrinivas/drime-toolkit && cd drime-toolkit
npm install && npm run generate     # writes the extension to ./generated/extension
npm run ui                          # serves the bridge the extension calls (port 8787)
```

Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and
select `generated/extension`. (The Chrome Web Store is optional — only for one-click
install + auto-update for non-technical users. Firefox accepts signed self-hosted XPIs.)

### Mail archive (folder-based, no tags)

Keep `.eml` files on Drime, organized into folders — the official API has no mail tags, so
everything is plain folders you can browse anywhere:

```bash
drime mail archive ./inbox/invoice.eml --folder Finance/2026-12   # upload + file into Email-Archive/Finance/2026-12
drime mail file-by-category --category Finance --query "invoice OR receipt"  # sort already-uploaded mail by search
drime mail index 488163222                                         # parsed subject/from/date/attachments (reuses view.email)
drime mail export 488163222                                        # download the raw .eml back out
```

`mail.archive` (fetch → upload → mkdir → move) and `mail.file-by-category` share the same
folder layout; `mail.index` reuses the `.eml` viewer; `mail.export` is the round-trip out.

## Features

**107 features, every one implemented** and exposed on all four surfaces — accounts,
workspace admin, files, file operations (unzip/convert/verify/metadata/paths), storage
cleanup, media conversion, contact sheets, backup (now verified), tracked sharing, viewers,
notes & notifications, Send & Track engagement, integrity audit, duplicate preview, vault
(structural), email archiving, a local file index, and one-way folder sync. No stubs: a
test (`catalog: public ships NO stubs`) fails the build if
a recipe isn't actually implemented, and a runtime-parity test fails if any op can't
resolve on `cli`, `daemon`, `browser` or `extension` (the local-index ops are the one
exception — see below). Browse them with `npm run cli`.

### Local file index — instant lookup, delta since last sync

The only **stateful** capability: a persistent local mirror of your drive (`src/index-store.ts`)
so lookups are instant and you can see exactly what changed. It touches the local
filesystem, so these ops run on `cli`/`daemon` only (like the `native:fs` providers in
`ops.ts`); on `browser`/`extension` they have no provider, by design. The crawl, backup
and restore use **only** the official API (`list` / `uploadFile` / `downloadBytes` /
`ensureFolder`); deltas are computed client-side because Drime has no server-side changes
endpoint.

```bash
drime index build                 # full crawl → ~/.drime/index.json (override: --index <path> or $DRIME_INDEX)
drime index find invoice          # INSTANT local lookup by name/path substring — no API call
drime index find '*.pdf'          # simple glob (* and ?)
drime index sync                  # re-crawl, report +added ~modified -deleted since last sync, then back up
drime index status                # entry count, last sync time, current drift
drime index backup                # upload the index to the hidden .drime-index/ folder on Drime
drime index restore               # pull it back down
```

| recipe | effects | what it does |
|--------|---------|--------------|
| `index.build` | write | full recursive crawl → persistent local JSON (`{id,name,path,parent_id,size,hash,updated_at,type}`) |
| `index.find <query>` | read | instant local lookup by name/path substring or simple glob — no API |
| `index.sync` | write | incremental re-crawl, added/modified/deleted delta vs the `lastSync` watermark, new watermark, auto-backup |
| `index.status` | read | entry count, `lastSync`, and current drift |
| `index.backup` / `index.restore` | write | push/pull the index JSON to/from the hidden `.drime-index/` folder |

## Extending

The engine is extended by **composition**, not by editing it — register additional ops
for a run and compile recipes against them:

```ts
import { run, builtinOps, compileRecipes, buildCli } from "drime-toolkit";
const registry = compileRecipes("./my-recipes", { extraOps: myOps });
const cli = buildCli(registry, { extraOps: myOps });
```

See [CONTRIBUTING.md](CONTRIBUTING.md) to add a feature.

## Layout

```
src/
  kernel.ts        the one runtime (router + effects gate + step executor)
  compile.ts       YAML → Feature[] compiler (meta-schema validated)
  ops.ts           the typed verb library + their providers
  custom-ops.ts    escape-hatch ops (thumbnail, sharelink, render, index.*)
  index-store.ts   the local file-index store (crawl, find, delta, load/save)
  viewers.ts       pure file→view-model parsers (.eml, csv, image, …)
  surfaces/        cli · mcp · ui · extension — each a generic function of the registry
  sdk/             the Drime Cloud client (official endpoints; types generated from spec/)
  recipes/*.yaml   the features (config)
bin/drime.mjs      the `drime` CLI / `drime mcp` entry point
action.yml         the GitHub Action
integrations/      cloudflare worker, …
spec/drime.openapi.yaml   the official API the SDK types are generated from
```

Every feature here is built strictly on Drime's **official published API**; nothing
depends on undocumented endpoints. Not affiliated with or endorsed by Drime.

## License

MIT
