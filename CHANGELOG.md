# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased] / [1.1.0]

### Changed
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

### Added
- `package-lock.json` to pin the dependency tree.
- `CHANGELOG.md`, `SECURITY.md`, and GitHub issue/PR templates.

## [1.0.1] - 2026-12-09

- Documentation and packaging fixes.

## [1.0.0] - 2026-12-09

- Initial release: config-driven toolkit for Drime Cloud. One YAML recipe registry
  compiled into a feature set exposed, unchanged, across CLI, MCP server, web UI and a
  browser extension, plus a typed SDK, a GitHub Action and a Cloudflare Worker. Built on
  Drime's published public API.

[Unreleased]: https://github.com/vaddisrinivas/drime-toolkit/compare/v1.0.1...HEAD
[1.0.1]: https://github.com/vaddisrinivas/drime-toolkit/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/vaddisrinivas/drime-toolkit/releases/tag/v1.0.0
