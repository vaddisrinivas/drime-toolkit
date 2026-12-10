# Writing a recipe

A **recipe** is a YAML file in `src/recipes/` that declares one feature: its inputs and
a small step pipeline over the shared **ops**. The compiler (`src/compile.ts`) validates
it against a meta-schema and turns it into a registry entry every surface consumes.

## Anatomy

```yaml
# maturity: live — one line on what this is
id: group.name              # kebab name; becomes the `group name` command / tool id
summary: One-line description
examples:                   # optional; first one shows in --help and MCP tool descriptions
  - drime group name arg --flag value
effects: read | write | destructive   # drives the confirm gate + MCP annotations
needs: [api, fs]            # advisory metadata
args:                       # positional on the CLI, in order
  input: { type: string, desc: what it is }
options:                    # --flags on the CLI, fields in the UI
  limit: { type: number, default: 50 }
steps:
  - <step>
  - <step>
```

## Field types

`string` · `number` (`min`/`max`) · `boolean` · `enum` (`values: [...]`) ·
`array` (`items: {type: ...}`) · `object` (`fields: {...}`). Add `default:`,
`optional: true`, `desc:`. On the CLI, arrays accept `a,b,c` and objects accept JSON.

## Steps

| Form | Meaning |
|------|---------|
| `- opName` | run a shared op |
| `- { op: opName, as: x, with: { k: v } }` | run an op, bind its result to `vars.x`, pass config |
| `- { custom: name, with: {...} }` | run a custom op (escape hatch for irreducible logic) |
| `- foreach: vars.list.entries` `  as: e` `  do: [ ... ]` | loop; `item` / `e` is the element |
| `- when: "input.n > 5"` `  do: [ ... ]` | run the branch when the condition holds |
| `- { stop: true }` | early-return the whole pipeline |

**Templates.** Inside `with:`, `{{path}}` resolves against `input`, `payload`, `vars`
and (in a loop) `item` — e.g. `{{input.folder}}`, `{{item.id}}`, `{{vars.listing.entries}}`.
A lone `{{path}}` keeps the value's type; inline `{{a}}/{{b}}` interpolates to a string.

**`when` comparisons.** `== != > < >= <=` over literals and dot-paths, plus bare
truthiness and `!path`. That is the whole branching grammar — no arbitrary code runs.

## Ops

Shared verbs (`src/ops.ts`): `fetch`, `upload`, `list`, `walk`, `search`, `me`, `usage`,
`mkdir`, `move`, `copy`, `star`, `restore`, `tag`, `trash`, `unshare`, `set`, `notify`,
`workspaces`, `wscreate`, `wsinfo`, `wsrename`, `wsdelete`, `wsroles`.
Custom ops (`src/custom-ops.ts`): `thumbnail`, `sharelink`, `render`, and the local
file-index ops `indexBuild`, `indexFind`, `indexSync`, `indexStatus`, `indexBackup`,
`indexRestore`.

Each op declares ordered **providers**; the kernel runs the first whose `supports(host)`
holds. That's how one definition uses native ffmpeg on the CLI and ffmpeg.wasm in a
browser. **Every op a recipe uses must resolve on every host** (`cli`, `daemon`,
`browser`, `extension`) or the parity test fails — the one exception is a local-only
feature (see below).

## Local-only (stateful) ops

Most recipes are pure, stateless pipelines over the live API. The local **file index**
(`src/index-store.ts`) is the one stateful capability: it keeps a persistent JSON mirror
of the drive on disk, so its ops touch the local filesystem and resolve on `cli`/`daemon`
only — exactly like the `native:fs` providers in `ops.ts`. On `browser`/`extension` they
legitimately have **no** provider; the runtime-parity test treats such a feature as
all-or-nothing per host (it must run on `cli`+`daemon`, and must never half-resolve
elsewhere). The index path defaults to `~/.drime/index.json`, overridable with the
`--index <path>` flag or the `DRIME_INDEX` env var (resolved by `resolveIndexPath`).

All drive access still goes through the **official API only**: `index.build`/`index.sync`
crawl with the paginated `list`, and `index.backup`/`index.restore` use `ensureFolder` +
`uploadFile` / `downloadBytes`. There is no server-side changes endpoint, so `index.sync`
computes the added/modified/deleted delta client-side from `updated_at` and the id set
difference against the stored `lastSync` watermark.

## Example

```yaml
# maturity: live — copy files matching a query into a backup folder
id: backup.snapshot
summary: Copy files matching a query into a backup folder
effects: write
args:
  query: { type: string, desc: which files to snapshot }
options:
  into: { type: string, default: backups }
steps:
  - { op: mkdir, as: dest, with: { path: "{{input.into}}/snapshot" } }
  - { op: search, as: hits, with: { query: "{{input.query}}" } }
  - foreach: vars.hits.entries
    as: e
    do:
      - { op: copy, with: { id: "{{item.id}}", to: "{{input.into}}/snapshot" } }
```

## Workspace admin

The `workspace.*` group manages Drime **workspaces** — useful on lifetime-deal accounts
that get no family sharing but up to 100 workspaces, so each workspace stands in for a
pseudo account. Every recipe is backed by a documented endpoint in
`spec/drime.openapi.yaml`:

| Recipe | Effects | Endpoint |
|--------|---------|----------|
| `workspace.ls` | read | `GET /me/workspaces` (name, `members_count`, role) |
| `workspace.create <name>` | write | `POST /workspace` |
| `workspace.info <id>` | read | `GET /workspace/{id}` |
| `workspace.rename <id> <name>` | write | `PUT /workspace/{id}` |
| `workspace.delete <id>` | destructive | `DELETE /workspace/{id}` (Laravel `_method` spoofing) |
| `workspace.roles` | read | `GET /workspace_roles` |
| `workspace.usage` | read | `GET /user/space-usage` |

### Pending: workspace member management

Inviting members, removing users, assigning per-member roles, and setting per-user
storage limits are **not implemented**: those endpoints are **not present** in
`spec/drime.openapi.yaml`. The spec lists a `workspace_members.invite` *permission* name
in the `/me/workspaces` example, but no request path, method, or body for it — so we do
not invent or guess one. These await endpoint discovery against a live account (e.g. via
the `webapp-api-recon` flow) before any recipe is added. Until then, manage members in
the Drime web UI.

## Worked family: `mail.*`

The mail recipes show how a cohesive feature set composes the shared ops without any new
op code — one pipeline each, folder-based (the official API has no mail tags):

- **`mail.archive`** (`fetch` → `upload` → `mkdir` + `move`) uploads a local `.eml` and
  files it into `{{base}}/{{folder}}`. It threads the uploaded entry id forward with
  `{{vars.stored.entryId}}` so the `move` lands the new file, not a searched one.
- **`mail.file-by-category`** (`mkdir` → `search` → `foreach` `move`) sorts mail that is
  *already* on Drive into the same folder layout by a search query.
- **`mail.index`** (`fetch` → `custom: render`) reuses the `.eml` viewer (same custom op as
  `view.email`) with `kind: email` forced, so the result is always the parsed
  subject/from/date/attachments card.
- **`mail.export`** (`fetch` → `set`) pulls a stored `.eml` back out by id — the raw bytes,
  no parsing. The round-trip counterpart to `mail.archive`.

## Worked family: `sync.folder` + `media.contact-sheet`

Two **composite** recipes built on capabilities already in the toolkit — the stateful
local index (`index.*`) and local ffmpeg (`media.*`) — showing that a new feature is
usually one custom op plus a few lines of YAML, not new plumbing.

### `sync.folder <local> <remote> [--dry-run]`

One-way **upload** sync of a local directory up to Drive, over the same local index the
`index.*` recipes keep (`src/index-store.ts`). The `syncFolder` custom op:

1. `walkLocalDir(local)` lists every file under the directory (relative paths, size,
   mtime floored to ms so the watermark round-trips exactly).
2. `planFolderSync(...)` — a **pure** function — diffs each file against the matching
   index entry (the mirror of what is already on Drive): **added** (no entry),
   **updated** (size differs or local mtime is past the entry's `updated_at`), or
   **skipped** (unchanged).
3. For added/updated it `ensureFolder`s the destination and `uploadFile`s the bytes
   (official API), then refreshes that index entry so the next run skips it.
4. `--dry-run` reports the same `{ added, updated, skipped }` counts but uploads nothing
   and leaves the index untouched.

It is **cli/daemon-only** (`native:fs`, filesystem access), exactly like the `index.*`
ops; on browser/extension it legitimately has no provider (the parity test treats such
local-only features as all-or-nothing off cli/daemon). Deltas are computed client-side
because there is no server-side changes endpoint. Example:

```sh
drime index build                       # mirror the drive once
drime sync folder ./photos Backups/photos --dry-run   # preview
drime sync folder ./photos Backups/photos             # upload new/changed only
```

### `media.contact-sheet <folder> [--columns N]`

For every image/video in a Drive folder, make a thumbnail and stitch them into **one**
contact-sheet PNG. The `contactSheet` custom op lists the folder (official paginated
`GET /drive/file-entries`), filters to image/video, downloads each, extracts a frame
with local **ffmpeg** (the same first-frame extraction `media.thumbnail` uses), scales
and pads them to a uniform cell, then tiles them with ffmpeg's `tile` filter into a
`ceil(sqrt(N))`-wide grid (override with `--columns`). The recipe's `upload` step stores
the sheet. Like the other `media.*` ops it is `native:ffmpeg` on cli/daemon with
`wasm:ffmpeg` / `bridge` **no-op** fallbacks, so the recipe still resolves on every host.

```sh
drime media contact-sheet Photos/2026            # auto grid
drime media contact-sheet Photos/2026 --columns 4
```
