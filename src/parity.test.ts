// The guarantee is a TEST, not a promise: if any surface drops any feature, CI goes red.
//   node --test proof/parity/parity.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { registry, byId } from "./registry.ts";
import { buildCli } from "./surfaces/cli.ts";
import { buildMcp } from "./surfaces/mcp.ts";
import { generateUi } from "./surfaces/ui.ts";
import { generateExtension } from "./surfaces/extension.ts";
import { resolveProvider, run } from "./kernel.ts";
import { compileOne } from "./compile.ts";
import { buildView } from "./viewers.ts";
import { loadIndex, resolveIndexPath, resetSimulatedEntries, setSimulatedEntries, type IndexEntry } from "./index-store.ts";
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
  //
  // The lone exception is the STATEFUL local-index capability: its ops touch the
  // local filesystem (native:fs), so like the native:fs providers in ops.ts they
  // support cli/daemon only. Such a feature is required to run fully on cli+daemon,
  // and must simply be ALL-OR-NOTHING on every other host (never half-resolved).
  const hosts: Host[] = ["cli", "daemon", "browser", "extension"];
  const ctx = (host: Host): OpCtx => ({ host, log() {}, bridge: "http://localhost:7777", vars: {}, providersUsed: {} });
  const resolvesOn = (op: string, host: Host) => !!resolveProvider(op, host, ctx(host));
  for (const f of registry) {
    const localOnly = f.run.ops.some((op) => !resolvesOn(op, "extension"));
    for (const host of hosts) {
      const anyResolves = f.run.ops.some((op) => resolvesOn(op, host));
      for (const op of f.run.ops) {
        const got = resolvesOn(op, host);
        if (host === "cli" || host === "daemon") {
          assert.ok(got, `${f.id}: op '${op}' has NO provider on host '${host}'`);
        } else if (!localOnly) {
          assert.ok(got, `${f.id}: op '${op}' has NO provider on host '${host}'`);
        } else {
          // local-only feature on a non-local host: all-or-nothing (no half-resolution)
          assert.equal(got, anyResolves, `${f.id}: op '${op}' half-resolves on host '${host}'`);
        }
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

test("workspace.ls: lists workspaces with members + role (simulated)", async () => {
  const f = byId("workspace.ls")!;
  const r = await run(f, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.workspaces, "api");
  const entries = r.result.entries as any[];
  assert.equal(entries.length, 2);
  assert.ok(entries.every((w) => "members" in w && "role" in w), "each row carries members + role");
});

test("workspace.create: POST /workspace returns the new workspace", async () => {
  const f = byId("workspace.create")!;
  const r = await run(f, { name: "Kids" }, { host: "extension", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.wscreate, "api");
  assert.equal((r.result.workspace as any).name, "Kids");
});

test("workspace.info: GET /workspace/{id} echoes the id", async () => {
  const f = byId("workspace.info")!;
  const r = await run(f, { id: 1873 }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.wsinfo, "api");
  assert.equal((r.result.workspace as any).id, 1873);
});

test("workspace.rename: PUT /workspace/{id} applies the new name", async () => {
  const f = byId("workspace.rename")!;
  const r = await run(f, { id: 1873, name: "Household" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.wsrename, "api");
  assert.deepEqual(r.result.workspace, { id: 1873, name: "Household" });
});

test("workspace.delete: destructive, gated by confirm, accumulates deleted", async () => {
  const f = byId("workspace.delete")!;
  const denied = await run(f, { id: 1874 }, { host: "cli", confirm: () => false });
  assert.equal(denied.ok, false);
  assert.match(denied.error!, /confirm/);
  const ok = await run(f, { id: 1874 }, { host: "cli", confirm: () => true });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.providersUsed.wsdelete, "api");
  assert.equal((ok.result.deleted as any[])[0].id, 1874);
});

test("workspace.roles: GET /workspace_roles lists role names", async () => {
  const f = byId("workspace.roles")!;
  const r = await run(f, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.wsroles, "api");
  const entries = r.result.entries as any[];
  assert.ok(entries.some((x) => x.name === "Workspace Owner"), "includes the owner role");
});

test("workspace.usage: reuses the space-usage op", async () => {
  const f = byId("workspace.usage")!;
  const r = await run(f, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.usage, "api");
  assert.ok((r.result.usage as any).usedGB >= 0, "surfaces a usage figure");
});

test("track.on / track.off: POST /track/setTracked toggles the flag (simulated)", async () => {
  const on = await run(byId("track.on")!, { id: 487159699 }, { host: "extension", confirm: () => true });
  assert.equal(on.ok, true, on.error);
  assert.equal(on.providersUsed.trackset, "api");
  assert.deepEqual((on.result.tracked as any[])[0], { id: 487159699, tracked: true });

  const off = await run(byId("track.off")!, { id: 487159699 }, { host: "cli", confirm: () => true });
  assert.equal(off.ok, true, off.error);
  assert.deepEqual((off.result.tracked as any[])[0], { id: 487159699, tracked: false });
});

test("track.ls: GET /track/all lists tracked files with view/download counts", async () => {
  const r = await run(byId("track.ls")!, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.trackls, "api");
  const entries = r.result.entries as any[];
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => "views" in e && "downloads" in e), "each row carries views + downloads");
  assert.equal(entries[0].views, 15);
});

test("track.stats: GET /track/infos/{id} returns counts + event log for one file", async () => {
  const r = await run(byId("track.stats")!, { id: 487159699 }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.trackstats, "api");
  const s = r.result.stats as any;
  assert.equal(s.id, 487159699);
  assert.equal(s.views, 2); // two view events in the simulated log
  assert.equal(s.downloads, 1); // one download event
  assert.equal(s.events.length, 3);
  assert.equal(s.events[0].action, "view");
});

test("report.engagement: composite assembles a views/downloads table over all tracked files", async () => {
  const r = await run(byId("report.engagement")!, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.trackls, "api");
  assert.equal(r.providersUsed.trackstats, "api"); // the per-file loop fired
  const files = r.result.files as any[];
  assert.equal(files.length, 2, "one row per tracked file");
  assert.ok(files.every((f) => "id" in f && "name" in f && "views" in f && "downloads" in f), "each row is a table entry");
  assert.equal(files[0].name, "proposal.pdf");
  assert.equal(files[0].views, 2); // counts derived from the per-file event log
});

// ---- workspace FAMILY power recipes (cross-workspace) ----
test("workspace.provision: creates a workspace then seeds the folder skeleton", async () => {
  const f = byId("workspace.provision")!;
  const r = await run(f, { name: "Grandma" }, { host: "extension", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.wscreate, "api");
  assert.equal(r.providersUsed.wsmkdir, "api");
  assert.equal((r.result.workspace as any).name, "Grandma");
  const created = r.result.created as any[];
  assert.equal(created.length, 3, "default skeleton has 3 folders");
  assert.ok(created.every((c) => c.workspaceId === (r.result.workspace as any).id), "every folder lands in the new workspace");
});

test("workspace.provision: honours a custom --folders list", async () => {
  const f = byId("workspace.provision")!;
  const r = await run(f, { name: "Kids", folders: "Documents,Photos,Homework" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual((r.result.created as any[]).map((c) => c.path), ["Documents", "Photos", "Homework"]);
});

test("workspace.report: one usage+files row per workspace", async () => {
  const f = byId("workspace.report")!;
  const r = await run(f, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.workspaces, "api");
  assert.equal(r.providersUsed.wsstats, "api");
  const report = r.result.report as any[];
  assert.equal(report.length, 2, "two simulated workspaces -> two rows");
  assert.ok(report.every((w) => "usedGB" in w && "files" in w && "name" in w), "each row carries usage + file stats");
});

test("workspace.clone-structure: recreates the source tree in every destination", async () => {
  const f = byId("workspace.clone-structure")!;
  const r = await run(f, { src: 1873, dst: "1874,1875" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.wstree, "api");
  assert.equal(r.providersUsed.wsmkdir, "api");
  const created = r.result.created as any[];
  // 4 simulated source folders x 2 destinations
  assert.equal(created.length, 8);
  assert.deepEqual([...new Set(created.map((c) => c.workspaceId))], [1874, 1875]);
});

test("workspace.broadcast-share: mints a public link for the folder", async () => {
  const f = byId("workspace.broadcast-share")!;
  const r = await run(f, { folder: "Shared" }, { host: "extension", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.wsshare, "api");
  const shares = r.result.shares as any[];
  assert.equal(shares.length, 1);
  assert.ok(String(shares[0].url).includes("/drive/s/"), "surfaces a public share url");
});

// ---- vault: structural / metadata recipes (no plaintext, no passphrase) ----
test("vault.status: GET /vault returns metadata (salt/iv/check), never decrypts", async () => {
  const r = await run(byId("vault.status")!, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.vaultStatus, "api");
  const vault = r.result.vault as any;
  assert.equal(vault.id, 993);
  assert.ok(vault.salt && vault.iv && vault.check, "exposes salt/iv/check for client-side key derivation");
  assert.equal(r.result.onboarded, true);
});

test("vault.create: POST /vault/create, write-gated, returns the vault", async () => {
  const f = byId("vault.create")!;
  const denied = await run(f, {}, { host: "cli", confirm: () => false });
  assert.equal(denied.ok, false);
  assert.match(denied.error!, /confirm/);
  const r = await run(f, {}, { host: "extension", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.vaultCreate, "api");
  assert.equal((r.result.vault as any).id, 993);
});

test("vault.ls: lists ciphertext references with encrypted flag (simulated)", async () => {
  const r = await run(byId("vault.ls")!, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.vaultLs, "api");
  const entries = r.result.entries as any[];
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => "encrypted" in e && "iv" in e && "hash" in e), "each row carries encrypted/iv/hash");
  assert.equal(entries[0].encrypted, true);
});

test("vault.mv: POST /vault/file-entries/move accumulates moved refs", async () => {
  const r = await run(byId("vault.mv")!, { ids: "111346,111348", to: 111347 }, { host: "extension", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.vaultMove, "api");
  const moved = (r.result.moved as any[])[0];
  assert.deepEqual(moved.entryIds, [111346, 111348]);
  assert.equal(moved.to, 111347);
});

test("vault.rm: destructive, confirm-gated, defaults to soft-delete", async () => {
  const f = byId("vault.rm")!;
  const denied = await run(f, { ids: "111344" }, { host: "cli", confirm: () => false });
  assert.equal(denied.ok, false);
  assert.match(denied.error!, /confirm/);
  const soft = await run(f, { ids: "111344" }, { host: "cli", confirm: () => true });
  assert.equal(soft.ok, true, soft.error);
  assert.equal(soft.providersUsed.vaultDelete, "api");
  assert.deepEqual((soft.result.deleted as any[])[0].entryIds, [111344]);
  assert.equal((soft.result.deleted as any[])[0].deleteForever, false, "defaults to the least-destructive option");
  const hard = await run(f, { ids: "111344,111345", forever: true }, { host: "cli", confirm: () => true });
  assert.equal((hard.result.deleted as any[])[0].deleteForever, true);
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

test("viewer: parseEml reads headers, html body and attachments", async () => {
  const v: any = await buildView(new TextEncoder().encode(EML), "mail.eml", "eml");
  assert.equal(v.kind, "email");
  assert.equal(v.from, "Alice <alice@example.com>");
  assert.match(v.subject, /Hello/);
  assert.match(v.html, /<b>bob<\/b>/);
  assert.match(v.text, /plain body/);
  assert.equal(v.attachments.length, 1);
  assert.equal(v.attachments[0].name, "report.pdf");
});

test("viewer: a csv auto-detects into a table model", async () => {
  const v: any = await buildView(new TextEncoder().encode("a,b\n1,2\n3,4"), "data.csv", "csv");
  assert.equal(v.kind, "table");
  assert.deepEqual(v.columns, ["a", "b"]);
  assert.equal(v.rows.length, 2);
});

test("viewer: csv handles quoted fields with embedded commas", async () => {
  const v: any = await buildView(new TextEncoder().encode('a,b\n"x,y",2'), "data.csv", "csv");
  assert.deepEqual(v.rows[0], ["x,y", "2"]);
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

// ---- local file index (the one stateful capability) ----
const tmpIndex = () => join(tmpdir(), `drime-index-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);

test("index.build then index.find: builds a local index and finds instantly (no API)", async () => {
  resetSimulatedEntries();
  const index = tmpIndex();

  const built = await run(byId("index.build")!, { index }, { host: "cli", confirm: () => true });
  assert.equal(built.ok, true, built.error);
  assert.equal(built.providersUsed.indexBuild, "native:fs");
  assert.equal(built.result.count, 5, "indexed all 5 simulated entries");

  // the JSON is actually persisted with a watermark
  const onDisk = await loadIndex(index);
  assert.equal(onDisk.entries.length, 5);
  assert.ok(onDisk.lastSync, "build records a lastSync watermark");

  // substring lookup
  const hit = await run(byId("index.find")!, { query: "invoice", index }, { host: "cli", confirm: () => true });
  assert.equal(hit.ok, true, hit.error);
  assert.equal((hit.result.entries as IndexEntry[]).length, 1);
  assert.equal((hit.result.entries as IndexEntry[])[0].name, "invoice-2026.pdf");

  // simple glob over name/path
  const glob = await run(byId("index.find")!, { query: "*.pdf", index }, { host: "cli", confirm: () => true });
  assert.equal((glob.result.entries as IndexEntry[]).length, 2, "two pdfs match *.pdf");
});

test("index.sync: computes added/modified/deleted delta since last sync", async () => {
  resetSimulatedEntries();
  const index = tmpIndex();

  await run(byId("index.build")!, { index }, { host: "cli", confirm: () => true });

  // mutate the (simulated) drive: add id 6, modify id 2 (bump updated_at past the watermark), delete id 5
  const next: IndexEntry[] = [
    { id: 1, name: "Documents", path: "Documents", parent_id: null, size: 0, type: "folder", updated_at: "2026-01-01T00:00:00.000Z" },
    { id: 2, name: "report.pdf", path: "Documents/report.pdf", parent_id: 1, size: 24000, hash: "h2b", type: "pdf", updated_at: "2026-06-01T00:00:00.000Z" },
    { id: 3, name: "invoice-2026.pdf", path: "Documents/invoice-2026.pdf", parent_id: 1, size: 8000, hash: "h3", type: "pdf", updated_at: "2026-01-03T00:00:00.000Z" },
    { id: 4, name: "Photos", path: "Photos", parent_id: null, size: 0, type: "folder", updated_at: "2026-01-01T00:00:00.000Z" },
    { id: 6, name: "new.txt", path: "new.txt", parent_id: null, size: 12, hash: "h6", type: "text", updated_at: "2026-06-02T00:00:00.000Z" },
  ];
  setSimulatedEntries(next);

  const synced = await run(byId("index.sync")!, { index }, { host: "cli", confirm: () => true });
  assert.equal(synced.ok, true, synced.error);
  assert.deepEqual(synced.result.counts, { added: 1, modified: 1, deleted: 1 });
  const delta = synced.result.delta as { added: IndexEntry[]; modified: IndexEntry[]; deleted: IndexEntry[] };
  assert.equal(delta.added[0].id, 6);
  assert.equal(delta.modified[0].id, 2);
  assert.equal(delta.deleted[0].id, 5);

  // index was rewritten to the new crawl + fresh watermark; sync auto-ran backup (simulated here)
  const onDisk = await loadIndex(index);
  assert.equal(onDisk.entries.length, 5);
  assert.ok(onDisk.lastSync);
  assert.equal((synced.result.backup as any).simulated, true, "sync auto-backs-up (simulated with no live client)");

  resetSimulatedEntries();
});

test("index.status: reports count + lastSync for a built index", async () => {
  resetSimulatedEntries();
  const index = tmpIndex();
  await run(byId("index.build")!, { index }, { host: "cli", confirm: () => true });
  const st = await run(byId("index.status")!, { index }, { host: "cli", confirm: () => true });
  assert.equal(st.ok, true, st.error);
  assert.equal(st.result.count, 5);
  assert.equal(st.result.exists, true);
  assert.ok(st.result.lastSync);
  assert.equal(typeof st.result.driftSeconds, "number");
});

test("index.find on a missing index returns empty (no throw, no API)", async () => {
  const index = tmpIndex(); // never built
  const r = await run(byId("index.find")!, { query: "anything", index }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal((r.result.entries as IndexEntry[]).length, 0);
});

test("index ops are cli/daemon-only (no provider on the extension host)", () => {
  const ctx: OpCtx = { host: "extension", log() {}, vars: {}, providersUsed: {} };
  assert.equal(resolveProvider("indexBuild", "extension", ctx), undefined);
  assert.equal(resolveProvider("indexFind", "cli", { ...ctx, host: "cli" })?.name, "native:fs");
});

test("resolveIndexPath: flag > DRIME_INDEX env > default", () => {
  assert.equal(resolveIndexPath("/x/a.json", {}), "/x/a.json");
  assert.equal(resolveIndexPath(undefined, { DRIME_INDEX: "/y/b.json" }), "/y/b.json");
  assert.match(resolveIndexPath(undefined, {}), /\.drime\/index\.json$/);
});

// ---- file-operation recipes over newly-exploited documented endpoints ----
test("files.unzip: POST /file-entries/{id}/extract (write, gated, simulated)", async () => {
  const f = byId("files.unzip")!;
  const denied = await run(f, { id: 486487814, to: "Unpacked" }, { host: "cli", confirm: () => false });
  assert.equal(denied.ok, false);
  assert.match(denied.error!, /confirm/);
  const r = await run(f, { id: 486487814, to: "Unpacked" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.extract, "api");
  assert.equal((r.result.extracted as any).status, "success");
  assert.equal((r.result.extracted as any).id, 486487814);
});

test("files.convert: POST /entry/convert (write, simulated)", async () => {
  const f = byId("files.convert")!;
  const r = await run(f, { id: 488163222, to: "png" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.convert, "api");
  assert.equal((r.result.converted as any).to, "png");
  assert.equal((r.result.converted as any).simulated, true);
});

test("files.verify: POST /file-entries/{id}/verify-integrity (read)", async () => {
  const f = byId("files.verify")!;
  const sha = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const r = await run(f, { id: 488163222, sha256: sha }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.verify, "api");
  assert.equal((r.result.integrity as any).verified, true);
  assert.equal((r.result.integrity as any).serverHash, sha);
});

test("files.metadata: POST /file-entries/{id}/metadata sets provided keys (write)", async () => {
  const f = byId("files.metadata")!;
  const r = await run(f, { id: 488163222, "last-modified": 1712345678000 }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.metadata, "api");
  assert.equal((r.result.metadata as any).updated, true);
  assert.deepEqual((r.result.metadata as any).keys, ["lastModified"]);
});

test("files.dedupe-check: node crypto hashes a local file, then checks existence (local-only)", async () => {
  const f = byId("files.dedupe-check")!;
  const p = join(tmpdir(), "dedupe-" + Date.now() + ".bin");
  writeFileSync(p, "hello dedupe");
  const r = await run(f, { path: p }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.dedupeCheck, "native:fs");
  assert.match(String(r.result.fileHash), /^[0-9a-f]{64}$/);
  assert.equal(r.result.exists, false);
  // local-only: no provider on the extension host
  const ctx: OpCtx = { host: "extension", log() {}, vars: {}, providersUsed: {} };
  assert.equal(resolveProvider("dedupeCheck", "extension", ctx), undefined);
});

test("files.path: GET /folders/{hash}/path returns a breadcrumb (read)", async () => {
  const f = byId("files.path")!;
  const r = await run(f, { hash: "7Hk2pQ" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.folderpath, "api");
  assert.ok((r.result.breadcrumb as any[]).length >= 1);
  assert.equal(r.result.pathString, "folder");
});

test("files.count: GET /folders/{id}/count returns a count (read)", async () => {
  const f = byId("files.count")!;
  const r = await run(f, { folder: "Documents" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.foldercount, "api");
  assert.equal(r.result.count, 16);
});

test("files.rename-safe: POST /entry/getAvailableName suggests a collision-free name (read)", async () => {
  const f = byId("files.rename-safe")!;
  const r = await run(f, { folder: "Documents", name: "report.pdf" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.availname, "api");
  assert.equal(r.result.requested, "report.pdf");
  assert.equal(r.result.available, "report (1).pdf");
});

test("storage.dedupe-sweep: groups by hash, trashes the extra copy (destructive, gated)", async () => {
  const f = byId("storage.dedupe-sweep")!;
  const denied = await run(f, { folder: "/" }, { host: "cli", confirm: () => false });
  assert.equal(denied.ok, false);
  assert.match(denied.error!, /confirm/);
  const r = await run(f, { folder: "/" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.walk, "api");
  assert.equal(r.providersUsed.dedupeScan, "pure");
  // ids 11 & 13 share hash "sha-dup-a" -> one duplicate group, one extra copy trashed
  assert.equal((r.result.duplicateGroups as any[]).length, 1);
  assert.equal((r.result.extras as any[]).length, 1);
  assert.equal((r.result.trashed as any[]).length, 1);
  assert.equal((r.result.trashed as any[])[0].id, 13);
});

test("backup.3-2-1: upload -> verify-integrity -> copy into a second folder (write)", async () => {
  const f = byId("backup.3-2-1")!;
  const r = await run(f, { input: "x", second: "Backups/2026" }, { host: "browser", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.upload, "api");
  assert.equal(r.providersUsed.verify, "api");
  assert.equal(r.providersUsed.copy, "api");
  assert.equal((r.result.integrity as any).verified, true);
  assert.equal((r.result.copied as any[]).length, 1);
  assert.equal((r.result.copied as any[])[0].to, "Backups/2026");
});

test("notes.ls: lists notes via the simulated GET /notes path", async () => {
  const r = await run(byId("notes.ls")!, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.noteslist, "api");
  const entries = r.result.entries as any[];
  assert.ok(entries.length >= 1, "returns notes");
  assert.ok("title" in entries[0] && "body" in entries[0], "note shape");
});

test("notes.get: fetches one note by id (simulated GET /getNote/{id})", async () => {
  const r = await run(byId("notes.get")!, { id: 2 }, { host: "browser", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.noteget, "api");
  assert.equal((r.result.entry as any).id, 2);
});

test("notes.new: creates a note (simulated POST /notes/create)", async () => {
  const r = await run(byId("notes.new")!, { title: "Ship it", body: "ok" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.notecreate, "api");
  assert.equal((r.result.entry as any).title, "Ship it");
});

test("notes.digest: folds every note into one markdown document (pure)", async () => {
  const r = await run(byId("notes.digest")!, {}, { host: "extension", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.notesdigest, "pure");
  const view = r.result.view as any;
  assert.equal(view.kind, "markdown");
  assert.match(r.result.markdown as string, /# Notes digest/);
  assert.match(r.result.markdown as string, /## /); // at least one note heading
});

test("notify.inbox: lists recent notifications (simulated GET /notifications)", async () => {
  const r = await run(byId("notify.inbox")!, { limit: 1 }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.notifications, "api");
  const entries = r.result.entries as any[];
  assert.equal(entries.length, 1, "limit honored");
  assert.ok("read" in entries[0], "notification shape");
});

// ---- sync.folder (one-way local -> Drive, over the local index) ----
test("sync.folder: added -> idempotent skip -> update on change; dry-run persists nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "drime-sync-"));
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "a.txt"), "aaa");
  writeFileSync(join(root, "sub", "b.txt"), "bbbb");
  const index = tmpIndex();

  // first run: both files are new -> uploaded (simulated), recorded under the remote folder
  const r1 = await run(byId("sync.folder")!, { local: root, remote: "Backups/phone", index }, { host: "cli", confirm: () => true });
  assert.equal(r1.ok, true, r1.error);
  assert.equal(r1.providersUsed.syncFolder, "native:fs");
  assert.deepEqual(r1.result.counts, { added: 2, updated: 0, skipped: 0 });
  const after1 = await loadIndex(index);
  assert.ok(after1.entries.some((e) => e.path === "Backups/phone/a.txt"), "records a.txt under the remote folder");
  assert.ok(after1.entries.some((e) => e.path === "Backups/phone/sub/b.txt"), "records nested sub/b.txt");

  // second run: nothing changed -> all skipped
  const r2 = await run(byId("sync.folder")!, { local: root, remote: "Backups/phone", index }, { host: "cli", confirm: () => true });
  assert.deepEqual(r2.result.counts, { added: 0, updated: 0, skipped: 2 });

  // change a.txt (size differs) -> exactly one update, the other still skipped
  writeFileSync(join(root, "a.txt"), "aaaaaaaa");
  const r3 = await run(byId("sync.folder")!, { local: root, remote: "Backups/phone", index }, { host: "cli", confirm: () => true });
  assert.deepEqual(r3.result.counts, { added: 0, updated: 1, skipped: 1 });

  // dry-run: a new file is planned as added but the index is left untouched
  writeFileSync(join(root, "c.txt"), "c");
  const before = (await loadIndex(index)).entries.length;
  const dry = await run(byId("sync.folder")!, { local: root, remote: "Backups/phone", index, "dry-run": true }, { host: "cli", confirm: () => true });
  assert.equal(dry.ok, true, dry.error);
  assert.equal(dry.result.dryRun, true);
  assert.deepEqual(dry.result.counts, { added: 1, updated: 0, skipped: 2 });
  assert.equal((await loadIndex(index)).entries.length, before, "dry-run persists nothing");
});

test("sync.folder is cli/daemon-only (no provider on the extension host)", () => {
  const ctx: OpCtx = { host: "extension", log() {}, vars: {}, providersUsed: {} };
  assert.equal(resolveProvider("syncFolder", "extension", ctx), undefined);
  assert.equal(resolveProvider("syncFolder", "daemon", { ...ctx, host: "daemon" })?.name, "native:fs");
});

// ---- media.contact-sheet (thumbnail every image/video, stitch into one sheet) ----
test("media.contact-sheet: stitches image/video thumbnails into one real PNG (cli + ffmpeg)", async () => {
  const r = await run(byId("media.contact-sheet")!, { folder: "Photos" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.contactSheet, "native:ffmpeg");
  assert.equal(r.result.count, 4, "4 image/video entries (the pdf is excluded)");
  assert.equal(r.result.columns, 2); // ceil(sqrt(4))
  assert.equal(r.result.format, "png");
  assert.ok((r.result.bytes as Uint8Array).length > 0, "produced a real tiled PNG");
  assert.ok(r.result.location, "the sheet was uploaded");
});

test("media.contact-sheet: honours --columns and is a wasm no-op on the extension host", async () => {
  const wide = await run(byId("media.contact-sheet")!, { folder: "Photos", columns: 4 }, { host: "cli", confirm: () => true });
  assert.equal(wide.ok, true, wide.error);
  assert.equal(wide.result.columns, 4);
  assert.equal(wide.result.rows, 1); // 4 entries, 4 cols

  const ext = await run(byId("media.contact-sheet")!, { folder: "Photos" }, { host: "extension", confirm: () => true });
  assert.equal(ext.ok, true, ext.error);
  assert.equal(ext.providersUsed.contactSheet, "wasm:ffmpeg");
  assert.equal(ext.result.format, "png");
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

// ---- empowerments: tracked shares, verified push, integrity audit, dedupe preview, mail note ----
test("files.share --track: creates the link, then enables Send & Track on the resolved id", async () => {
  const r = await run(byId("files.share")!, { entry: "487159699" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.trackset, "api");
  const tracked = r.result.tracked as any[];
  assert.ok(Array.isArray(tracked) && tracked[0].tracked === true, "track.on fired");
  assert.equal(tracked[0].id, 487159699);
});

test("files.share --track=false: shares without tracking", async () => {
  const r = await run(byId("files.share")!, { entry: "487159699", track: false }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.trackset, undefined, "no trackset when --track false");
});

test("files.share --track: skips tracking for a non-numeric path (no trackId resolved)", async () => {
  const r = await run(byId("files.share")!, { entry: "Reports/q4.pdf" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.result.tracked, undefined, "trackId absent for a path, so trackset never runs");
});

test("files.bulk-share --track: shares AND tracks every match", async () => {
  const r = await run(byId("files.bulk-share")!, { query: "report" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.trackset, "api");
  assert.ok((r.result.tracked as any[]).length >= 2, "every match tracked");
});

test("backup.push --verify: uploads then verifies stored-content integrity", async () => {
  const r = await run(byId("backup.push")!, { input: "sample" }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.verify, "api");
  assert.equal((r.result.integrity as any).verified, true);
});

test("files.audit: verifies every walked file and accumulates a per-file report", async () => {
  const r = await run(byId("files.audit")!, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  const audited = r.result.audited as any[];
  assert.ok(audited.length >= 2, "one row per file that carries a hash");
  assert.ok(audited.every((a) => a.verified === true), "all verified in simulation");
});

test("storage.find-dupes: reports duplicate groups WITHOUT trashing (read-only)", async () => {
  const r = await run(byId("storage.find-dupes")!, {}, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal((r.result.duplicateGroups as any[]).length, 1);
  assert.equal((r.result.extras as any[]).length, 1);
  assert.equal(r.providersUsed.trash, undefined, "never trashes");
});

test("mail.archive --note: files the eml then records a searchable note", async () => {
  const r = await run(byId("mail.archive")!, { input: "sample", note: true }, { host: "cli", confirm: () => true });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.notecreate, "api");
  assert.ok(String((r.result.entry as any).title).startsWith("Archived:"), "note titled from the archived file");
});
