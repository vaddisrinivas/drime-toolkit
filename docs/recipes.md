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
Booleans accept true/false, 1/0 and yes/no. Flags may be written `--key=value`; unknown
flags and extra positionals are errors. `destructive` features ask for confirmation
(`--yes` skips it, and is required when there is no terminal).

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

**`when` comparisons.** Three operators — `==` `>` `<` — over literals and dot-paths,
plus bare truthiness (`when: input.dryRun`). That is the whole branching grammar: no
arbitrary code runs, and any other operator (`!=`, `>=`, `&&`, …) is rejected on purpose.
Need richer logic? Put it in an op, not the recipe.

## Ops

Shared verbs (`src/ops.ts`): `fetch`, `ffmpeg`, `upload`, `list`, `walk`, `search`, `me`,
`usage`, `set`, `mkdir`, `move`, `copy`, `star`, `restore`, `trash`, `unshare`,
`extract`, `verify`, `metadata`, `folderpath`, `foldercount`, `availname`,
`notifications`, `trackset`, `trackls`, `trackstats`, `workspaces`, `wscreate`,
`wsinfo`, `wsrename`, `wsdelete`, `wsroles`, `wsstats`, `wsmkdir`, `wstree`, `wsshare`,
`vaultStatus`, `vaultLs`, `vaultMove`, `vaultDelete`.
Custom ops (`src/custom-ops.ts`): `thumbnail`, `sharelink`, `render`, `contactSheet`,
`dedupeScan`, `dedupeCheck`, `syncFolder`, `offload`, and the local file-index ops
`indexBuild`, `indexFind`, `indexSync`, `indexStatus`, `indexBackup`, `indexRestore`.

Each op declares ordered **providers**; the kernel runs the first whose `supports(host)`
holds. Before running anything, every op in the feature must have a provider on the host,
otherwise the run fails and nothing is executed. Every feature must resolve on `cli` and
`daemon`; media (ffmpeg) and local-file features do not run directly on `browser` or
`extension`.

## Local-only (stateful) ops

Most recipes are pure, stateless pipelines over the live API. The local **file index**
(`src/index-store.ts`) is the one stateful capability: it keeps a persistent JSON mirror
of the drive on disk, so its ops touch the local filesystem and resolve on `cli`/`daemon`
only — exactly like the `native:fs` providers in `ops.ts`. On `browser`/`extension` they
legitimately have **no** provider; the runtime-parity test treats such a feature as
all-or-nothing per host (it must run on `cli`+`daemon`, and must never half-resolve
elsewhere). The index path defaults to `~/.drime/index.json`, overridable with the
`--index <path>` flag or the `DRIME_INDEX` env var (resolved by `resolveIndexPath`).
With `DRIME_SIMULATE=1` the default is `~/.drime/index.simulated.json`.

Only a missing file is not an error. An unreadable file, invalid JSON or JSON
without an `entries` array is an error and the file is left untouched; `index.build` and
`index.restore` first move it to `<path>.corrupt-<timestamp>`. Writes go to a temp file that
is renamed over the index, keeping its mode; a symlinked index is written through.

Each index records whose drive it mirrors in `owner`: the API base, the user id and the
workspace id (never a token, name or email). Every live command that uses the index first
asks `GET /users/me`, and stops if that gives no user id.

- Default path: if `~/.drime/index.json` belongs to someone else, a sibling is used instead,
  `index.u<userId>-w<workspaceId>.json` (plus a hash of the API base if it is not the
  default), and the log says so.
- `--index` or `DRIME_INDEX`: a file that belongs to someone else is an error.
- `sync.folder`, `storage.offload` and `index.backup` trust only an index that records the
  current owner. With no file, or one without `owner`, they read Drive first (this can take a
  while on a large Drive); `index.backup` saves the result before uploading it. `index.build`
  and `index.sync` read Drive anyway (`index.sync` counts every entry of an unowned index as
  added). A file without `owner` that has entries is copied to `<path>.unowned-<timestamp>`
  before it is replaced. Dry runs write nothing.
- `index.restore` refuses a backup that belongs to someone else. A backup without `owner`
  is restored as it is and checked by the next command.
- `index.find` and `index.status` make no API call: they read the chosen or default file,
  return its `owner`, and mention sibling files.
- A simulated run will not write over an index that has an `owner`.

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
  # exclude: skip the destination folder so the snapshot is not copied into itself
  - { op: search, as: hits, with: { query: "{{input.query}}", exclude: "{{payload.folderId}}" } }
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

### Family power recipes (cross-workspace)

A lifetime-deal account gets up to ~100 workspaces, so these treat the whole set as a
fleet of pseudo accounts — provisioning, reporting, cloning and sharing **across** them:

| Recipe | Effects | Endpoint(s) |
|--------|---------|-------------|
| `workspace.provision <name> [--folders a,b,c]` | write | `POST /workspace` then `POST /folders?workspaceId=` per folder |
| `workspace.report` | read | `GET /me/workspaces`, then `GET /user/space-usage` + `GET /workspace_files` per workspace |
| `workspace.clone-structure <srcId> <dstId,...>` | write | `GET /drive/file-entries?workspaceId=` (read tree) + `POST /folders?workspaceId=` (recreate) |
| `workspace.broadcast-share <folder> [--workspace id]` | write | `POST /file-entries/{id}/shareable-link` |

**How cross-workspace works.** The SDK fixes one `workspaceId` at construction, but every
documented drive endpoint also accepts `?workspaceId=` (see the `WorkspaceId` parameter and
`/workspace_files` in the spec). `drime.withWorkspace(id)` re-binds a lightweight client to
a different workspace — same token, base and retry policy — so `list` / `ensureFolder` /
`space-usage` carry the right context. The `wsstats`, `wsmkdir`, `wstree` and `wsshare` ops
use it; each has a live and a simulated branch, exercised via the simulated path in
`src/parity.test.ts`.

**`broadcast-share` scope.** The documented API has **no** endpoint to attach an existing
entry into another workspace, so "broadcast" does not mean a per-workspace grant. It mints
one **public shareable link** for the folder (optionally password-protected / expiring),
which is reachable from every pseudo-account. Use `--workspace <id>` to pick which
workspace the folder is resolved in (default `0` = personal). Granting named users is the
separate, documented `POST /file-entries/{id}/share` (email) path — not folded in here.

### Pending: workspace member management

Inviting members, removing users, assigning per-member roles, and setting per-user
storage limits are **not implemented**: those endpoints are **not present** in
`spec/drime.openapi.yaml`. They are not in the official docs, so not included. Manage
members in the Drime web UI.

## Worked family: `mail.*`

The mail recipes show how a cohesive feature set composes the shared ops without any new
op code — one pipeline each, folder-based (the official API has no mail tags):

- **`mail.archive`** (`fetch` → `upload` → `mkdir` + `move`) uploads a local `.eml` and
  files it into `{{base}}/{{folder}}`. It threads the uploaded entry id forward with
  `{{vars.stored.entryId}}` so the `move` lands the new file, not a searched one.
- **`mail.file-by-category`** (`mkdir` → `search` → `foreach` `move`) sorts mail that is
  *already* on Drive into the same folder layout by a search query. The search matches
  file names, not mail subject or sender. To read a message's subject/from/date/attachments
  use `view.email`.
- **`mail.export`** (`fetch` → `set`) pulls a stored `.eml` back out by id — the raw bytes,
  no parsing. The round-trip counterpart to `mail.archive`.

## File operations

The `files.*` / `storage.dedupe-sweep` / `backup.3-2-1` recipes exploit documented
Drime endpoints the toolkit didn't use before. Each op has a live (`ctx.drime`) branch
and a simulated branch, so the parity tests run offline. Every shape is confirmed against
`spec/drime.openapi.yaml`:

| Recipe | Effects | Endpoint |
|--------|---------|----------|
| `files.unzip <id> [--to <folder>] [--password <p>]` | write | `POST /file-entries/{id}/extract` |
| `files.verify <id> <sha256>` | read | `POST /file-entries/{id}/verify-integrity` |
| `files.metadata <id> [--last-modified <ms>] [--exif <json>] [--live-photo-cid <id>]` | write | `POST /file-entries/{id}/metadata` |
| `files.dedupe-check <path>` | read | local SHA-256 (node `crypto`) + `POST /file-entries/hash/check` |
| `files.path <hash>` | read | `GET /folders/{folderHash}/path` |
| `files.count <folder>` | read | `GET /folders/{folderId}/count` |
| `files.rename-safe <folder> <name>` | read | `POST /entry/getAvailableName` |
| `storage.dedupe-sweep [--folder <p>]` | destructive | `walk` + client-side hash grouping + `trash` |
| `backup.3-2-1 <path> [--second <folder>]` | write | `fetch` → `upload` → `verify-integrity` → `duplicate` |

Notes:

- **`files.verify`** takes the expected hash you already hold (e.g. the digest
  `files.dedupe-check` printed, or your local copy's). The server recomputes the stored
  content's SHA-256 and compares; on the first call it also persists the computed hash.
- **`files.metadata`** only *sets* metadata — the official API exposes no GET for it — so
  it is a `write`. At least one of `--last-modified` / `--exif` / `--live-photo-cid` must
  be given (the server 422s on an empty body).
- **`files.dedupe-check`** hashes the file **locally** with node `crypto` in a
  `native:fs` provider (cli/daemon only, like the index ops), then asks the server whether
  that content hash already exists.
- **`storage.dedupe-sweep`** groups by content hash **client-side**: `/file-entries/hash/check`
  probes one hash at a time, so the sweep walks the drive (the existing `walk` op, which
  surfaces each entry's recorded content hash, `file_hash`), keeps the first copy of each
  duplicate group, and trashes the rest via the existing `trash` op (never deletes forever).
  Zero-size files and files without a recorded hash are ignored.
- **`backup.3-2-1`** threads the uploaded entry's id forward: it uploads a first copy,
  verifies its integrity against the SHA-256 computed from the local file (and fails if it
  does not match), then duplicates the entry into a second folder.

## Notifications: `notify.*`

Spec-backed verbs over Drime's documented notification endpoints.

| Recipe | Effect | Endpoint |
| --- | --- | --- |
| `notify.inbox [--limit N]` | read | `GET /notifications` (paginated; reads `pagination.data`) |

- **`notify.inbox`** handles either response envelope — Drime's `/notifications` returns a
  Laravel `pagination` object, so the op reads `pagination.data` and surfaces `total`.
  `--limit` maps to `per_page`.

## Send & Track: `track.*` + `report.engagement`

Drime share links can record who viewed or downloaded a file ("Send & Track"). The
`track.*` group drives the documented `/track/*` endpoints in `spec/drime.openapi.yaml`;
`report.engagement` composes them into one table — no new op code beyond `trackls`,
`trackstats`, and the shared `foreach`/accumulator grammar.

| Recipe | Effects | Endpoint |
|--------|---------|----------|
| `track.on <id>` | write | `POST /track/setTracked` `{file_id, tracked:true}` |
| `track.off <id>` | write | `POST /track/setTracked` `{file_id, tracked:false}` |
| `track.ls` | read | `GET /track/all` (per-file `views_number`, `dl_number`) |
| `track.stats <id>` | read | `GET /track/infos/{entryId}` (per-view event log) |
| `report.engagement` | read | `GET /track/all` → `foreach` `GET /track/infos/{entryId}` |

- **`track.on` / `track.off`** (`trackset`) toggle the tracked flag for one file entry.
  Both map to the same `POST /track/setTracked`, differing only in the `tracked` literal.
- **`track.ls`** (`trackls`) lists every tracked file with its aggregate view/download
  counts, paginated via the SDK's `paginate` (`/track/all` nests rows under `pagination`).
- **`track.stats`** (`trackstats` → `set`) returns the per-view **event log** for one file
  — `GET /track/infos/{entryId}` yields `views[]` (each `view`/`download` with date, IP,
  location, and viewer email when logged in), which the op folds into `{views, downloads,
  events}` counts.
- **`report.engagement`** (`trackls` → `foreach` `trackstats`) walks every tracked file and
  pulls its event log; each `trackstats` pass appends a `{id, name, views, downloads}` row
  to the `files` accumulator (the same loop-threading `files.bulk-share` uses for links),
  so the result is a ready-to-render engagement table.

## Worked family: `vault.*`

The `vault.*` group operates on Drime **Vault** — a **client-side encrypted** store. The
encryption key is derived from the user's **Vault Pass (password)**, not the API token, so
a plain token can see **structure and ciphertext references but never plaintext**. Every
recipe here is spec-backed and touches metadata/ciphertext only — none decrypts or encrypts:

| Recipe | Effects | Endpoint |
|--------|---------|----------|
| `vault.status` | read | `GET /vault` (id, salt, iv, check, onboarded) |
| `vault.ls [--folder <id>] [--backup] [--limit <n>]` | read | `GET /vault/file-entries` |
| `vault.mv <ids> <to>` | write | `POST /vault/file-entries/move` |
| `vault.rm <ids> --forever` | destructive | `POST /vault/delete-entries` |

`vault.status` returns `salt`/`iv`/`check` so a client *could* derive the key — the recipe
itself never does. `vault.ls` returns entry ids, names, sizes, `is_encrypted`, `iv` and
`hash` as the API returns them (names may themselves be client-encrypted). Vault deletion
is permanent: the docs require `deleteForever: true`, so `vault.rm` fails without
`--forever`. Set up the vault and its password in the Drime web app.

### Pending: end-to-end `vault.put` / `vault.get` (encrypt/decrypt)

Local encrypt-upload (`vault.put`) and download-decrypt (`vault.get`) are **not shipped**.
Per the NO-STUBS rule, a put/get recipe that cannot actually round-trip would be a stub, so
it is left out. The investigation is written up in
[`docs/vault-e2e-spike.md`](vault-e2e-spike.md): in short, Drime Vault uses **scrypt →
XSalsa20-Poly1305** for file contents and **AES-EME** for names — neither is a WebCrypto
primitive — and the scrypt parameters and `check`-validation algorithm are unpublished, so
a verified WebCrypto round-trip is not currently possible.

## Worked family: `sync.folder` + `media.contact-sheet`

Two **composite** recipes built on capabilities already in the toolkit — the stateful
local index (`index.*`) and local ffmpeg (`media.*`) — showing that a new feature is
usually one custom op plus a few lines of YAML, not new plumbing.

### `sync.folder <local> <remote> [--dry-run] [--include-hidden]`

One-way **upload** sync of a local directory up to Drive, over the same local index the
`index.*` recipes keep (`src/index-store.ts`). The `syncFolder` custom op:

1. `walkLocalDir(local)` lists the files under the directory (relative paths, size,
   mtime floored to ms so the watermark round-trips exactly). Some are left out, see below.
2. `planFolderSync(...)` — a **pure** function — diffs each file against the matching
   index entry (the mirror of what is already on Drive): **added** (no entry),
   **updated** (size differs or local mtime is past the entry's `updated_at`), or
   **skipped** (unchanged).
3. For added/updated it `ensureFolder`s the destination and `uploadFile`s the bytes
   (official API), then refreshes that index entry so the next run skips it.
4. `--dry-run` reports the same `{ added, updated, skipped }` counts but uploads nothing
   and leaves the index untouched.

By default the walk leaves out, and counts in the result's `excluded: { hidden, secret,
symlink, unreadable }` (also on `--dry-run`):

- **hidden**: anything with a path segment starting with `.` (`.env`, `.git/…`).
- **secret**: `*.pem`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.kdbx`, `*.ppk`, `id_rsa*`,
  `id_dsa*`, `id_ecdsa*`, `id_ed25519*` and `*.key` (Apple Keynote documents are kept).
  Matching is by name, ignores case, and does not catch every kind of credential file.
- **symlink**: symlinked files and folders are never uploaded or followed. The folder you
  name may itself be a symlink.

`--include-hidden` also uploads hidden and key/credential files; it does not affect symlinks.
Files that an earlier run already uploaded stay on Drime and in the index.

`storage.offload` uses the same walk with no override: hidden, key/credential and symlinked
files are never uploaded or moved to the Trash.

For both, a missing folder is an error (`folder not found: ...`). A subfolder or file that
cannot be read is logged, counted in `excluded.unreadable` and left out; the rest continues.

`storage.offload --apply true` needs an existing `~/.Trash` when any file is to be purged,
and otherwise stops before uploading. If the Trash is on another volume, the file is copied
there, checked by size and SHA-256, and only then removed.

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
the sheet. Like the other `media.*` recipes it needs ffmpeg and runs on cli/daemon only.

```sh
drime media contact-sheet Photos/2026            # auto grid
drime media contact-sheet Photos/2026 --columns 4
```

## Empowerments: new ops composed into existing workflows

These reuse the file-ops / tracking ops across older recipes — no new endpoints.

| Recipe | Change | Endpoint(s) added |
| --- | --- | --- |
| `files.share` | `--track` (default **on**) enables Send & Track on the shared entry; only fires when the entry resolved to a numeric id | `POST /track/setTracked` |
| `files.bulk-share` | `--track` (default **on**) tracks every matched file as it is shared | `POST /track/setTracked` per match |
| `backup.push` | `--verify` (default **on**) checks stored-content integrity right after upload | `POST /file-entries/{id}/verify-integrity` |
| **`storage.find-dupes`** (new, read) | safe read-only preview of `dedupe-sweep`: walk + `dedupeScan`, report duplicate groups without trashing | `GET /drive/file-entries` |
| **`files.audit`** (new, read) | integrity audit across a folder: walk, then `verify` each file that has a recorded content hash (others are skipped), accumulating a per-file report | `POST /file-entries/{id}/verify-integrity` per file |

- The `verify` op now also appends each result to an `audited` accumulator (for `files.audit`) while keeping the single `integrity` field (for `files.verify`).
- `sharelink` surfaces a scalar `trackId` (the resolved numeric entry id) so tracked-share only fires on a real id, never on a bare path.
- Collision-safe copy/move was **not** added: the server's `/file-entries/duplicate` and `/move` endpoints already handle name collisions.
