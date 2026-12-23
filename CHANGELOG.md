# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased / 1.1.0

### Changed
- The spec now covers Drime's documented API (their published OpenAPI file plus endpoints
  documented only on docs.drime.cloud), including Sign, Pages, Boards and Databases (types only,
  no recipes yet).
- **Breaking:** without a token, commands that need Drime now stop with an error; set
  `DRIME_SIMULATE=1` for sample data.
- **Breaking:** destructive commands now ask for confirmation, and need `--yes` when there
  is no terminal.
- **Breaking:** the CLI rejects unknown flags and extra arguments, and boolean options
  reject unrecognised values.
- **Breaking:** `vault.rm` requires `--forever`; vault deletion is permanent.
- **Breaking:** `account.usage` and `workspace.report` rename `limitGB` to `availableGB` (it
  was always the space still available).
- Media features run on `cli`/`daemon` only; the web UI and extension use a local
  `drime ui` server.
- Reduced hand-rolled code by adopting maintained libraries:
  - MCP stdio server now uses `@modelcontextprotocol/sdk` (real handshake + protocol
    version negotiation) instead of a hand-rolled JSON-RPC loop.
  - Email/MIME parsing in the file viewers now uses `postal-mime` (nested multipart,
    charsets, encoded words); `buildView` is now async.
  - CSV/TSV parsing now uses `csv-parse`, fixing quoted fields that contain delimiters
    or newlines.
  - `jsonschema.ts` calls zod v4's native `z.toJSONSchema` directly (removed the manual
    fallback).
- Relaxed `engines.node` to `>=20` for the published package (it ships transpiled
  `dist/`); building/running from source still needs Node 23.6+ for type stripping. The
  build now targets `node20` so `dist/` cannot emit newer syntax.

### Removed
- Dropped the unused `openapi-fetch` runtime dependency (only the generated types are
  used, via the `openapi-typescript` dev dependency).
- **Breaking:** removed features that are not backed by Drime's official docs: the
  `notes.ls`, `notes.get`, `notes.new`, `notes.digest`, `files.tag-matching`,
  `files.tag-folder`, `storage.tag-all`, `storage.tag-big`, `storage.tag-old` and
  `storage.tag-recent` recipes, the `tag` and `note*` ops, and `mail.archive --note`.
- **Breaking:** removed the `files.convert`, `files.sharelink`, `office.ticket-attach`,
  `storage.quota-notify`, `storage.cleanup` (use `storage.trash-empty`), `storage.du` (use
  `storage.tree`), `vault.create`, `mail.index` (use `view.email`), `account.space`,
  `account.whoami`, `workspace.usage` and `media.frame` (use `media.thumbnail`) recipes;
  the `convert`, `notify` and `vaultCreate` ops; the `--notify` option of
  `storage.dedupe-sweep` and `storage.quota-guard`; and the placeholder `wasm:ffmpeg` and
  `bridge` providers.

### Fixed
- Files with no date no longer match `>`/`<` age rules, and `workspace.broadcast-share`
  accepts a folder path or id and refuses the drive root.
- `"false"` is no longer read as true; `--yes` no longer swallows the next argument.
- Backups verify against the local file's SHA-256; duplicate detection and audit use the
  recorded content hash.
- "File" storage recipes no longer act on whole folders, and move/copy recipes skip their
  own destination folder.
- `files.share` honours `--allowDownload false` and fails if a requested link restriction
  is not applied; `files.revoke-share` deletes the public link.
- `index.restore` restores the newest backup, not the oldest.
- `drime ui` now exists, and the extension popup renders.

### Security
- The web UI server binds to 127.0.0.1, checks Host and Origin, and no longer serves
  arbitrary files.
- Uploads no longer send the full local path as the file name.
- `files.share` no longer echoes the link password.

### Added
- `package-lock.json` to pin the dependency tree.
- `CHANGELOG.md`, `SECURITY.md`, and GitHub issue/PR templates.

## 1.0.1 - 2026-12-09

- Documentation and packaging fixes.

## 1.0.0 - 2026-12-09

- Initial release: config-driven toolkit for Drime Cloud. One YAML recipe registry
  compiled into a feature set exposed, unchanged, across CLI, MCP server, web UI and a
  browser extension, plus a typed SDK, a GitHub Action and a Cloudflare Worker. Built on
  Drime's published public API.
