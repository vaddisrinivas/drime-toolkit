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

**`when` comparisons.** Three operators — `==` `>` `<` — over literals and dot-paths,
plus bare truthiness (`when: input.notify`). That is the whole branching grammar: no
arbitrary code runs, and any other operator (`!=`, `>=`, `&&`, …) is rejected on purpose.
Need richer logic? Put it in an op, not the recipe.

## Ops

Shared verbs (`src/ops.ts`): `fetch`, `upload`, `list`, `walk`, `search`, `me`, `usage`,
`mkdir`, `move`, `copy`, `star`, `restore`, `tag`, `trash`, `unshare`, `set`, `notify`,
`workspaces`, `wscreate`, `wsinfo`, `wsrename`, `wsdelete`, `wsroles`,
`noteslist`, `noteget`, `notecreate`, `notesdigest`, `notifications`.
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

## File operations

The `files.*` / `storage.dedupe-sweep` / `backup.3-2-1` recipes exploit documented
Drime endpoints the toolkit didn't use before. Each op has a live (`ctx.drime`) branch
and a simulated branch, so the parity tests run offline. Every shape is confirmed against
`spec/drime.openapi.yaml`:

| Recipe | Effects | Endpoint |
|--------|---------|----------|
| `files.unzip <id> [--to <folder>] [--password <p>]` | write | `POST /file-entries/{id}/extract` |
| `files.convert <id> --to <fmt>` | write | `POST /entry/convert` (source = the entry's download URL) |
| `files.verify <id> <sha256>` | read | `POST /file-entries/{id}/verify-integrity` |
| `files.metadata <id> [--last-modified <ms>] [--exif <json>] [--live-photo-cid <id>]` | write | `POST /file-entries/{id}/metadata` |
| `files.dedupe-check <path>` | read | local SHA-256 (node `crypto`) + `POST /file-entries/hash/check` |
| `files.path <hash>` | read | `GET /folders/{folderHash}/path` |
| `files.count <folder>` | read | `GET /folders/{folderId}/count` |
| `files.rename-safe <folder> <name>` | read | `POST /entry/getAvailableName` |
| `storage.dedupe-sweep [--folder <p>] [--notify <t>]` | destructive | `walk` + client-side hash grouping + `trash` |
| `backup.3-2-1 <path> [--second <folder>]` | write | `fetch` → `upload` → `verify-integrity` → `duplicate` |

Notes:

- **`files.convert`** complements the local-ffmpeg `media.*` recipes: the cloud does the
  conversion, no local tooling. `/entry/convert` takes a source *URL*, so for an entry id
  the op uses that entry's authenticated download URL as the source and sends
  `{url, filename, outputformat}`.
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
  probes one hash at a time, so the sweep walks the drive (the existing `walk` op, which now
  also surfaces each entry's `hash`), keeps the first copy of each duplicate group, and
  trashes the rest via the existing `trash` op (never deletes forever).
- **`backup.3-2-1`** threads the uploaded entry's id + hash forward: it uploads a first
  copy, verifies its integrity against the returned hash, then duplicates the entry into a
  second folder — the two copies plus the integrity result are the "3-2-1" payoff.

## Notes & notifications: `notes.*`, `notify.*`

Spec-backed verbs over Drime's documented notes and notification endpoints.

| Recipe | Effect | Endpoint |
| --- | --- | --- |
| `notes.ls` | read | `GET /notes` (list all notes) |
| `notes.get <id>` | read | `GET /getNote/{id}` (one note) |
| `notes.new --title T [--body B]` | write | `POST /notes/create` |
| `notes.digest` | read | pure composer over `GET /notes` |
| `notify.inbox [--limit N]` | read | `GET /notifications` (paginated; reads `pagination.data`) |

- **`notes.digest`** (`notesdigest` → `set`) is a pure op: it reads every note once and
  folds `title` + `body` into a single markdown document, returned as both `markdown`
  (string) and a `{ kind: markdown }` `view` ViewModel (see `src/viewers.ts`). No extra
  API call beyond the one list.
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
| `track.stats <id>` | read | `GET /track/infos/{id}` (per-view event log) |
| `report.engagement` | read | `GET /track/all` → `foreach` `GET /track/infos/{id}` |

- **`track.on` / `track.off`** (`trackset`) toggle the tracked flag for one file entry.
  Both map to the same `POST /track/setTracked`, differing only in the `tracked` literal.
- **`track.ls`** (`trackls`) lists every tracked file with its aggregate view/download
  counts, paginated via the SDK's `paginate` (`/track/all` nests rows under `pagination`).
- **`track.stats`** (`trackstats` → `set`) returns the per-view **event log** for one file
  — `GET /track/infos/{id}` yields `views[]` (each `view`/`download` with date, IP,
  location, and viewer email when logged in), which the op folds into `{views, downloads,
  events}` counts. (The spec's older `isTracked/isLimited` shape was corrected to this
  event-log response per `docs.drime.cloud/api-reference/tracking/get-tracking-stats`.)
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
| `vault.create` | write | `POST /vault/create` |
| `vault.ls [--folder <id>] [--backup] [--limit <n>]` | read | `GET /vault/file-entries` |
| `vault.mv <ids> <to>` | write | `POST /vault/file-entries/move` |
| `vault.rm <ids> [--forever]` | destructive | `POST /vault/delete-entries` |

`vault.status` returns `salt`/`iv`/`check` so a client *could* derive the key — the recipe
itself never does. `vault.ls` returns entry ids, names, sizes, `is_encrypted`, `iv` and
`hash` as the API returns them (names may themselves be client-encrypted). `vault.rm`
defaults to the least-destructive `deleteForever=false`; pass `--forever` to purge.

`vault.create` POSTs the documented endpoint. The spec HAR did **not** capture its exact
payload; the public docs show `{"password": "..."}`, but whether the vault's `salt`/`check`
are derived client-side or server-side is **not resolved by the docs** — so this recipe
sends no passphrase and leaves key setup to the spike below.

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

## Empowerments: new ops composed into existing workflows

These reuse the file-ops / tracking / notes ops across older recipes — no new endpoints.

| Recipe | Change | Endpoint(s) added |
| --- | --- | --- |
| `files.share` | `--track` (default **on**) enables Send & Track on the shared entry; only fires when the entry resolved to a numeric id | `POST /track/setTracked` |
| `files.bulk-share` | `--track` (default **on**) tracks every matched file as it is shared | `POST /track/setTracked` per match |
| `backup.push` | `--verify` (default **on**) checks stored-content integrity right after upload | `POST /file-entries/{id}/verify-integrity` |
| `mail.archive` | `--note` (opt-in) records a searchable Drime note for the archived email | `POST /notes/create` |
| **`storage.find-dupes`** (new, read) | safe read-only preview of `dedupe-sweep`: walk + `dedupeScan`, report duplicate groups without trashing | `GET /drive/file-entries` |
| **`files.audit`** (new, read) | integrity audit across a folder: walk, then `verify` each file's hash, accumulating a per-file report | `POST /file-entries/{id}/verify-integrity` per file |

- The `verify` op now also appends each result to an `audited` accumulator (for `files.audit`) while keeping the single `integrity` field (for `files.verify`).
- `sharelink` surfaces a scalar `trackId` (the resolved numeric entry id) so tracked-share only fires on a real id, never on a bare path.
- Collision-safe copy/move was **not** added: the server's `/file-entries/duplicate` and `/move` endpoints already handle name collisions, and server-side conversion already ships as `files.convert`.
