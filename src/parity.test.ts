// The guarantee is a TEST, not a promise: if any surface drops any feature, CI goes red.
//   node --test proof/parity/parity.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { registry, byId } from "./registry.ts";
import { buildCli } from "./surfaces/cli.ts";
import { buildMcp } from "./surfaces/mcp.ts";
import { generateUi } from "./surfaces/ui.ts";
import { generateExtension } from "./surfaces/extension.ts";
import { resolveProvider, run } from "./kernel.ts";
import { compileOne } from "./compile.ts";
import { buildView } from "./viewers.ts";
import type { OpCtx } from "./ops.ts";
import type { Host } from "./registry.ts";

test("parity: every surface exposes every feature", async () => {
  const cli = buildCli();
  const mcp = buildMcp();
  const ui = await generateUi(join(tmpdir(), "drime-ui-" + Date.now()));
  const ext = await generateExtension(join(tmpdir(), "drime-ext-" + Date.now()));
  for (const f of registry) {
    assert.ok(cli.exposes(f.id), `CLI missing ${f.id}`);
    assert.ok(mcp.exposes(f.id), `MCP missing ${f.id}`);
    assert.ok(ui.ids.includes(f.id), `UI missing ${f.id}`);
    assert.ok(ext.ids.includes(f.id), `extension missing ${f.id}`);
  }
});

test("catalog: public ships NO stubs (every recipe is implemented, no todo op)", () => {
  // Public is honest: it only carries recipes it actually implements. A `todo` op
  // marks an unimplemented stub, and the public catalog ships none.
  const stubs = registry.filter((f) => f.run.ops.includes("todo")).map((f) => f.id);
  assert.equal(stubs.length, 0, `stub recipes in public: ${stubs.join(", ")}`);
});

test("runtime parity: every feature resolves a provider for every op on EVERY host", () => {
  // The real guarantee behind "install only the Chrome extension and all of it works":
  // not just that a surface *lists* a feature, but that every op it uses has a provider
  // that supports that host. If any op can't resolve on 'extension', this goes red.
  const hosts: Host[] = ["cli", "daemon", "browser", "extension"];
  const ctx = (host: Host): OpCtx => ({ host, log() {}, bridge: "http://localhost:7777", vars: {}, providersUsed: {} });
  for (const f of registry) {
    for (const host of hosts) {
      const c = ctx(host);
      for (const op of f.run.ops) {
        assert.ok(resolveProvider(op, host, c), `${f.id}: op '${op}' has NO provider on host '${host}'`);
      }
    }
  }
});

test("runtime parity: the browser extension host runs a representative feature", async () => {
  // prove execution (not just resolution) on host=extension for a write workflow
  const f = byId("storage.star-all")!;
  const r = await run(f, { folder: "/" }, { host: "extension", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal((r.result.starred as any[]).length, 4);
});

test("capability router: ffmpeg provider per host", () => {
  const ctx = (bridge?: string): OpCtx => ({ host: "cli", log() {}, bridge });
  assert.equal(resolveProvider("ffmpeg", "cli", ctx())?.name, "native:ffmpeg");
  assert.equal(resolveProvider("ffmpeg", "daemon", ctx())?.name, "native:ffmpeg");
  assert.equal(resolveProvider("ffmpeg", "browser", ctx())?.name, "wasm:ffmpeg");
  assert.equal(resolveProvider("ffmpeg", "extension", ctx())?.name, "wasm:ffmpeg");
  // an api-only op resolves everywhere:
  assert.equal(resolveProvider("list", "browser", ctx())?.name, "api");
});

test("MCP annotations derive from effects", () => {
  const mcp = buildMcp();
  const conv = mcp.tools.find((t) => t.name === "media.convert")!;
  const list = mcp.tools.find((t) => t.name === "storage.list")!;
  assert.equal(conv.annotations.readOnlyHint, false);
  assert.equal(conv.annotations.destructiveHint, false);
  assert.equal(list.annotations.readOnlyHint, true);
});

test("MCP: callTool runs a feature and returns its result (the server path)", async () => {
  const mcp = buildMcp();
  const r = await mcp.callTool("account.report", {});
  assert.equal(r.ok, true, r.error);
  assert.ok((r.result as any).report, "tool call produced a report");
});

test("same feature, different hosts, different providers — one definition", async () => {
  const f = byId("media.convert")!;
  const onCli = await run(f, { input: "sample", to: "gif" }, { host: "cli", confirm: () => true });
  assert.equal(onCli.ok, true, onCli.error);
  assert.equal(onCli.providersUsed.ffmpeg, "native:ffmpeg");
  assert.ok(onCli.result.location, "cli run should produce a file location");

  const onBrowser = await run(f, { input: "x", to: "gif" }, { host: "browser", confirm: () => true });
  assert.equal(onBrowser.ok, true, onBrowser.error);
  assert.equal(onBrowser.providersUsed.ffmpeg, "wasm:ffmpeg");
  assert.equal(onBrowser.providersUsed.upload, "api");
});

test("compiler: array + object fields coerce from strings", () => {
  const f = compileOne(
    `id: share.x\nsummary: x\neffects: write\noptions:\n  emails: {type: array, items: {type: string}, default: []}\n  policy: {type: object, fields: {download: {type: boolean, default: true}, password: {type: string, optional: true}}, optional: true}\nsteps: [{custom: sharelink}]`,
    "share.x.yaml",
  );
  const parsed = (f.options as any).safeParse({ emails: "a@x.com, b@x.com", policy: '{"download":false,"password":"hunter2"}' });
  assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  assert.deepEqual(parsed.data.emails, ["a@x.com", "b@x.com"]);
  assert.equal(parsed.data.policy.download, false);
  assert.equal(parsed.data.policy.password, "hunter2");
  // defaults fill when omitted
  const d = (f.options as any).safeParse({});
  assert.deepEqual(d.data.emails, []);
});

test("compiler: unknown custom step is rejected", () => {
  assert.throws(
    () => compileOne(`id: bad.x\nsummary: x\neffects: read\nsteps: [{custom: nope}]`, "bad.x.yaml"),
    /custom step "nope" not found/,
  );
});

test("custom step runs: media.thumbnail -> native:ffmpeg, real png", async () => {
  const f = byId("media.thumbnail")!;
  const r = await run(f, { input: "sample" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.thumbnail, "native:ffmpeg");
  assert.equal(r.result.format, "png");
});

test("files.sharelink: array/object flow through a real recipe (browser host)", async () => {
  const f = byId("files.sharelink")!;
  const r = await run(
    f,
    { path: "report.pdf", emails: "a@x.com,b@x.com", policy: '{"download":true}' },
    { host: "browser", confirm: () => true },
  );
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.sharelink, "api");
  assert.match(String(r.result.location), /^drime:\/\/share\//);
});

test("files.release: upload + share link yields a shareUrl", async () => {
  const f = byId("files.release")!;
  const r = await run(f, { input: "x" }, { host: "browser", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.match(String(r.result.shareUrl), /^drime:\/\/share\//);
  assert.equal(r.providersUsed.sharelink, "api");
});

test("files.bulk-share: one collected link per match", async () => {
  const f = byId("files.bulk-share")!;
  const r = await run(f, { query: "report" }, { host: "browser", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.ok(Array.isArray(r.result.shares), "collects a shares list");
  assert.ok((r.result.shares as any[]).length >= 2, "two simulated entries match 'report'");
});

test("account.report: summarizes identity + usage in one call", async () => {
  const f = byId("account.report")!;
  const r = await run(f, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.ok((r.result.report as any)?.user, "report includes identity");
  assert.ok((r.result.report as any)?.usage, "report includes usage");
});

const EML = [
  "From: Alice <alice@example.com>",
  "To: Bob <bob@example.com>",
  "Subject: Hello =?utf-8?B?8J+Riw==?=",
  "Date: Mon, 1 Dec 2026 10:00:00 +0000",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="BB"',
  "",
  "--BB",
  "Content-Type: text/plain",
  "",
  "plain body",
  "--BB",
  "Content-Type: text/html",
  "",
  "<p>hi <b>bob</b></p>",
  "--BB",
  'Content-Type: application/pdf; name="report.pdf"',
  'Content-Disposition: attachment; filename="report.pdf"',
  "Content-Transfer-Encoding: base64",
  "",
  "AAAA",
  "--BB--",
  "",
].join("\n");

test("viewer: parseEml reads headers, html body and attachments", () => {
  const v: any = buildView(new TextEncoder().encode(EML), "mail.eml", "eml");
  assert.equal(v.kind, "email");
  assert.equal(v.from, "Alice <alice@example.com>");
  assert.match(v.subject, /Hello/);
  assert.match(v.html, /<b>bob<\/b>/);
  assert.equal(v.text.trim(), "plain body");
  assert.equal(v.attachments.length, 1);
  assert.equal(v.attachments[0].name, "report.pdf");
});

test("viewer: a csv auto-detects into a table model", () => {
  const v: any = buildView(new TextEncoder().encode("a,b\n1,2\n3,4"), "data.csv", "csv");
  assert.equal(v.kind, "table");
  assert.deepEqual(v.columns, ["a", "b"]);
  assert.equal(v.rows.length, 2);
});

test("mail.archive: fetch -> upload -> move files a local .eml into a category folder", async () => {
  const f = byId("mail.archive")!;
  const r = await run(f, { input: "x", folder: "Finance/2026-12" }, { host: "browser", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.upload, "api");
  assert.equal(r.providersUsed.move, "api");
  const moved = r.result.moved as any[];
  assert.equal(moved.length, 1, "exactly one entry filed");
  assert.equal(moved[0].to, "Email-Archive/Finance/2026-12");
});

test("mail.index: fetch -> render reuses the email viewer (parsed headers)", async () => {
  const emlPath = join(tmpdir(), "mail-index-" + Date.now() + ".eml");
  writeFileSync(emlPath, EML);
  const r = await run(byId("mail.index")!, { input: emlPath }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.render, "pure");
  const view = r.result.view as any;
  assert.equal(view.kind, "email");
  assert.equal(view.from, "Alice <alice@example.com>");
  assert.match(view.subject, /Hello/);
  assert.equal(view.attachments.length, 1);
});

test("mail.export: fetch downloads raw .eml bytes by id", async () => {
  const f = byId("mail.export")!;
  const r = await run(f, { input: "488163222" }, { host: "browser", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.fetch, "api");
  assert.ok((r.result.bytes as Uint8Array).length > 0, "produced downloadable bytes");
  assert.equal(r.result.exported, "488163222");
});

test("viewer: view.file wires fetch -> render on the extension host", async () => {
  const f = byId("view.file")!;
  const r = await run(f, { input: "x", kind: "text" }, { host: "extension", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.render, "pure");
  assert.ok((r.result as any).view, "produces a view model");
});

test("grammar: foreach + when + templated with (the 73% loop case)", async () => {
  const y = [
    "id: x.clean",
    "summary: trash empty entries",
    "effects: destructive",
    "steps:",
    "  - { op: walk, as: listing }",
    "  - foreach: vars.listing.entries",
    "    as: e",
    "    do:",
    "      - when: item.isEmpty",
    "        do:",
    '          - { op: trash, with: { id: "{{item.id}}", name: "{{item.name}}" } }',
  ].join("\n");
  const f = compileOne(y, "x.clean.yaml");
  assert.deepEqual(f.run.ops, ["walk", "trash"]); // flattened across the loop
  const r = await run(f, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.walk, "api");
  assert.equal(r.providersUsed.trash, "api"); // the when-branch inside foreach fired
});

test("grammar: when-false skips its branch", async () => {
  const y = `id: x.noop\nsummary: x\neffects: read\nsteps:\n  - { op: usage, as: u }\n  - when: "vars.u.entry.nonexistent"\n    do:\n      - { op: trash, with: { id: 1 } }`;
  const f = compileOne(y, "x.noop.yaml");
  const r = await run(f, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.trash, undefined); // branch skipped
});

test("grammar: comparison when + stop (the 14% branching case)", async () => {
  // numeric >, string ==, and early-return stop — the three things branching recipes need
  const y = [
    "id: x.guard",
    "summary: threshold + switch + dry-run",
    "effects: read",
    "options:",
    "  dryRun: { type: boolean, default: false }",
    "  mode: { type: string, default: a }",
    "  n: { type: number, default: 10 }",
    "steps:",
    '  - when: "input.dryRun == true"',
    "    do:",
    "      - { op: set, with: { out: preview } }",
    "      - stop: true",
    '  - when: "input.n > 5"',
    "    do:",
    "      - { op: set, with: { big: true } }",
    '  - when: "input.mode == \'a\'"',
    "    do:",
    "      - { op: set, with: { picked: a } }",
    '  - when: "input.mode == \'b\'"',
    "    do:",
    "      - { op: set, with: { picked: b } }",
  ].join("\n");
  const f = compileOne(y, "x.guard.yaml");

  // dryRun path short-circuits before any comparison branch runs
  const dry = await run(f, { dryRun: true, n: 99, mode: "b" }, { host: "cli", confirm: () => true });
  assert.equal(dry.ok, true, dry.error);
  assert.equal(dry.result.out, "preview");
  assert.equal(dry.result.big, undefined); // stop halted the pipeline
  assert.equal(dry.result.picked, undefined);

  // live path: numeric > fires, string == dispatches to exactly one branch
  const live = await run(f, { dryRun: false, n: 7, mode: "b" }, { host: "cli", confirm: () => true });
  assert.equal(live.result.out, undefined);
  assert.equal(live.result.big, true); // 7 > 5
  assert.equal(live.result.picked, "b"); // mode=='b', not 'a'

  // threshold false: 3 > 5 is false
  const small = await run(f, { n: 3, mode: "a" }, { host: "cli", confirm: () => true });
  assert.equal(small.result.big, undefined);
  assert.equal(small.result.picked, "a");
});

test("grammar: foreach threads the accumulator payload back to the parent", async () => {
  // star every walked entry; the `starred` accumulator must survive the loop and surface
  const y = [
    "id: x.starall",
    "summary: star everything walked",
    "effects: write",
    "steps:",
    "  - { op: walk, as: listing }",
    "  - foreach: vars.listing.entries",
    "    as: e",
    "    do:",
    '      - { op: star, with: { id: "{{item.id}}", name: "{{item.name}}" } }',
  ].join("\n");
  const f = compileOne(y, "x.starall.yaml");
  const r = await run(f, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal((r.result.starred as any[]).length, 4); // all 4 simulated walk entries, not lost in the loop
});

test("effects gate blocks when confirm denies (write only)", async () => {
  const f = byId("media.convert")!;
  const denied = await run(f, { input: "sample" }, { host: "cli", confirm: () => false });
  assert.equal(denied.ok, false);
  assert.match(denied.error!, /confirm/);
  // read features are never gated:
  const list = byId("storage.list")!;
  const ok = await run(list, { folder: "/" }, { host: "cli", confirm: () => false });
  assert.equal(ok.ok, true);
});
