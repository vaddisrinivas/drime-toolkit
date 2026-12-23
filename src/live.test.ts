// Behaviour against a LIVE client, with a fake `fetch`: what is actually sent to
// Drime (method, path, query, body) and what must never be. No network, no token.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { registry, byId } from "./registry.ts";
import { run, type RunOpts } from "./kernel.ts";
import { createDrime } from "./sdk/index.ts";
import { buildCli } from "./surfaces/cli.ts";
import { generateExtension } from "./surfaces/extension.ts";
import { toJsonSchema } from "./jsonschema.ts";
import { jsonSafe } from "./surface-data.ts";
import { loadIndex, resolveIndexPath, saveIndex } from "./index-store.ts";

const root = mkdtempSync(join(tmpdir(), "drime-live-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.stdin.isTTY = false; // the confirm gate must behave as in a script

const OLD = "2001-01-01T00:00:00.000Z";
const NOW = new Date().toISOString();
const entry = (id: number, name: string, o: Record<string, unknown> = {}) =>
  ({ id, name, type: "file", parent_id: null, file_size: 10, hash: `enc${id}`, updated_at: NOW, ...o });
const folder = (id: number, name: string, o: Record<string, unknown> = {}) => entry(id, name, { type: "folder", file_size: 0, ...o });

type Call = { method: string; path: string; query: URLSearchParams; body: any };
type Fake = { entries?: any[]; link?: Record<string, unknown>; verified?: boolean; bytes?: Uint8Array; workspaceId?: number; failUpload?: number };

function fake(o: Fake = {}) {
  const calls: Call[] = [];
  const entries = [...(o.entries ?? [])];
  let nextId = 900;
  let uploads = 0;
  const impl = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const path = u.pathname.replace("/api/v1", "");
    const type = req.headers.get("content-type") ?? "";
    const body = type.includes("json") ? await req.json() : type.includes("multipart") ? Object.fromEntries((await req.formData()) as any) : undefined;
    calls.push({ method: req.method, path, query: u.searchParams, body });
    const json = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status, headers: { "content-type": "application/json" } });
    if (path === "/users/me") return json({ user: { id: 1 } });
    if (path.startsWith("/file-entries/download/")) return new Response((o.bytes ?? new TextEncoder().encode("Subject: hi\n\nbody")) as any);
    if (path === "/drive/file-entries") {
      const parent = u.searchParams.get("parentIds");
      const q = u.searchParams.get("query");
      return json({ data: entries.filter((e) => (q !== null ? e.name.includes(q) : String(e.parent_id) === String(parent))), last_page: 1 });
    }
    const model = /^\/file-entries\/(\d+)\/model$/.exec(path);
    if (model) return json({ fileEntry: entries.find((e) => e.id === Number(model[1])) ?? entry(Number(model[1]), "mail.eml") });
    if (path === "/user/space-usage") return json({ used: 2e9, available: 5e9 });
    if (path === "/uploads") {
      if (++uploads === o.failUpload) return json({ message: "boom" }, 422);
      return json({ fileEntry: entry(nextId++, (body.file as File).name) });
    }
    if (path === "/folders") {
      const f = folder(nextId++, body.name, { parent_id: body.parentId });
      entries.push(f);
      return json({ folder: f });
    }
    if (path.endsWith("/verify-integrity")) return json({ verified: o.verified ?? true });
    if (path.endsWith("/shareable-link")) return json({ link: { hash: "abc", ...o.link } });
    return json({ status: "success" });
  }) as typeof fetch;
  const drime = createDrime({ token: "test", fetch: impl, retryBaseMs: 0, maxRetries: 0, workspaceId: o.workspaceId });
  const sent = (method: string, path: string | RegExp) =>
    calls.filter((c) => c.method === method && (typeof path === "string" ? c.path === path : path.test(c.path)));
  return { drime, calls, sent };
}

const go = (id: string, input: Record<string, unknown>, o: Partial<RunOpts> = {}) =>
  run(byId(id)!, input, { host: "cli", requireLive: true, confirm: () => true, ...o });

const local = (name: string, content = "hello") => {
  const p = join(mkdtempSync(join(root, "f-")), name);
  writeFileSync(p, content);
  return p;
};

test("booleans: \"false\" is false, junk is rejected, the schema still says boolean", async () => {
  const f = fake();
  const r = await go("backup.push", { input: local("a.txt"), verify: "false" }, { drime: f.drime });
  assert.equal(r.ok, true, r.error);
  assert.equal(f.sent("POST", /verify-integrity/).length, 0);
  const bad = await go("backup.push", { input: "x", verify: "maybe" }, { drime: f.drime });
  assert.match(bad.error!, /invalid input/);
  assert.equal(toJsonSchema(byId("backup.push")!).properties.verify.type, "boolean");
});

test("cli parsing: a switch never swallows a folder; unknown flags and extra args are errors", async () => {
  const f = fake({ entries: [folder(1, "Photos"), folder(2, "empty", { parent_id: 1 })] });
  const cli = buildCli(undefined, { drime: f.drime, requireLive: true });
  const ok: any = await cli.run(["storage", "trash-empty", "--yes", "Photos"]);
  assert.equal(ok.ok, true, ok.error);
  assert.deepEqual(f.sent("POST", "/file-entries/delete").map((c) => c.body.entryIds), [["2"]]);
  const before = f.calls.length;
  for (const [argv, msg] of [
    [["storage", "trash-empty", "--yes", "--dryrun"], /unknown flag --dryrun/],
    [["storage", "trash-empty", "Photos", "Docs", "--yes"], /unexpected argument: Docs/],
    [["storage", "list", "--limit"], /needs a value/],
  ] as const) assert.match(((await cli.run([...argv])) as any).error, msg);
  assert.equal(f.calls.length, before);
  const eq: any = await cli.run(["storage", "list", "--limit=1", "--folder=1"]);
  assert.equal(eq.result.entries.length, 1, eq.error);
});

test("cli confirm: a destructive command without a terminal is refused and sends nothing", async () => {
  const f = fake({ entries: [folder(1, "empty")] });
  const r: any = await buildCli(undefined, { drime: f.drime }).run(["storage", "trash-empty"]);
  assert.equal(r.ok, false);
  assert.match(r.error, /--yes/);
  assert.equal(f.calls.length, 0);
});

test("no token: fails clearly, writes nothing, and never touches the real index", async () => {
  const outDir = join(root, "out");
  const push = await go("backup.push", { input: local("a.txt") }, { outDir });
  assert.match(push.error!, /DRIME_API_TOKEN is not set/);
  assert.equal(existsSync(outDir), false);
  const index = join(root, "none.json");
  assert.match((await go("index.build", { index })).error!, /DRIME_API_TOKEN/);
  assert.equal(existsSync(index), false);
  const id = await go("view.email", { input: "488163222" });
  assert.match(id.error!, /DRIME_API_TOKEN/);
  assert.equal(basename(resolveIndexPath(undefined, { DRIME_SIMULATE: "1" })), "index.simulated.json");
  assert.equal(resolveIndexPath("/x/a.json", { DRIME_SIMULATE: "1" }), "/x/a.json");
});

test("preflight: a host that cannot run every op sends nothing", async () => {
  const f = fake();
  const r = await go("media.to-gif", { input: "1" }, { host: "browser", drime: f.drime });
  assert.equal(r.ok, false);
  assert.equal(f.calls.length, 0);
});

test("fetch: an id on the cli is downloaded under its real name; a local path uploads under its basename", async () => {
  const f = fake();
  const r = await go("view.file", { input: "488163222" }, { drime: f.drime });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.providersUsed.fetch, "api");
  assert.equal((r.result.view as any).kind, "email");
  assert.equal(f.sent("GET", "/file-entries/488163222/model").length, 1);

  const path = local("notes.txt");
  await go("backup.push", { input: path }, { drime: f.drime });
  assert.equal((f.sent("POST", "/uploads")[0].body.file as File).name, "notes.txt");

  const missing = await go("view.file", { input: join(root, "nope.txt") }, { drime: f.drime });
  assert.match(missing.error!, /ENOENT/);
});

test("content hashes: duplicates come from file_hash; empty files are ignored", async () => {
  const f = fake({
    entries: [
      entry(1, "a", { file_hash: "s1" }), entry(2, "b", { file_hash: "s1" }),
      entry(3, "c", { file_hash: "e", file_size: 0 }), entry(4, "d", { file_hash: "e", file_size: 0 }),
    ],
  });
  const r = await go("storage.dedupe-sweep", {}, { drime: f.drime });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(f.sent("POST", "/file-entries/delete").map((c) => c.body.entryIds), [["2"]]);
});

test("backup: sends the real SHA-256 and fails when the stored file does not verify", async () => {
  const path = local("a.txt", "payload");
  const sha = createHash("sha256").update("payload").digest("hex");
  const good = fake();
  const ok = await go("backup.push", { input: path }, { drime: good.drime });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(good.sent("POST", "/uploads")[0].body.fileHash, sha);
  assert.equal(good.sent("POST", /verify-integrity/)[0].body.sha256, sha);

  const bad = fake({ verified: false });
  for (const id of ["backup.push", "backup.3-2-1"]) {
    const r = await go(id, { input: path }, { drime: bad.drime });
    assert.equal(r.ok, false, id);
    assert.match(r.error!, /verify failed/);
  }
  assert.equal(bad.sent("POST", "/file-entries/duplicate").length, 0);
});

test("\"file\" recipes never act on a folder", async () => {
  const f = fake({ entries: [folder(1, "Old", { updated_at: OLD }), entry(2, "new.txt", { parent_id: 1 }), entry(3, "old.txt", { updated_at: OLD })] });
  const r = await go("storage.trash-old", {}, { drime: f.drime });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(f.sent("POST", "/file-entries/delete").map((c) => c.body.entryIds), [["3"]]);
});

test("a destination folder is never processed into itself", async () => {
  const entries = [folder(1, "Large"), entry(2, "kept.big", { parent_id: 1, file_size: 500 }), entry(3, "move.big", { file_size: 500 })];
  for (const [id, input] of [["storage.move-big", { minBytes: 100 }], ["files.move-matching", { query: ".big", dest: "Large" }]] as const) {
    const f = fake({ entries });
    const r = await go(id, input, { drime: f.drime });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(f.sent("POST", "/file-entries/move").map((c) => c.body.entryIds), [["3"]], id);
  }
  const f = fake({ entries });
  await go("files.move-folder", { dest: "Large" }, { drime: f.drime });
  assert.deepEqual(f.sent("POST", "/file-entries/move").map((c) => c.body.entryIds), [["3"]]);
});

test("folder args: digits are an id, a leading slash makes it a path", async () => {
  const f = fake({ entries: [folder(7, "2026")] });
  await go("storage.list", { folder: "2026" }, { drime: f.drime });
  assert.deepEqual(f.calls.map((c) => c.query.get("parentIds")), ["2026"]);
  await go("storage.list", { folder: "/2026" }, { drime: f.drime });
  assert.equal(f.calls.at(-1)!.query.get("parentIds"), "7");
});

test("share: resolves a path, sends camelCase keys only, refuses a weaker link than asked", async () => {
  const entries = [folder(1, "Docs"), entry(2, "q4.pdf", { parent_id: 1 })];
  const f = fake({ entries });
  const r = await go("files.share", { entry: "Docs/q4.pdf", expires: "2027-01-01", allowDownload: "false" }, { drime: f.drime });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(f.sent("POST", "/file-entries/2/shareable-link")[0].body, {
    expiresAt: "2027-01-01", allowDownload: false,
  });
  assert.equal(f.sent("POST", "/track/setTracked")[0].body.file_id, 2);
  assert.equal(r.result.passwordProtected, undefined);

  const stale = fake({ entries, link: { expires_at: null } });
  assert.match((await go("files.expiring-share", { path: "2", expires: "2027-01-01" }, { drime: stale.drime })).error!, /expiry/);
  const open = fake({ entries, link: { allow_download: true } });
  assert.match((await go("files.share", { entry: "2", allowDownload: false }, { drime: open.drime })).error!, /download/);

  const none = fake({ entries });
  assert.match((await go("files.share", { entry: "2", expires: "7d" }, { drime: none.drime })).error!, /ISO date/);
  assert.match((await go("files.share", { entry: "Docs/nope.pdf" }, { drime: none.drime })).error!, /not found/);
  assert.equal(none.sent("POST", /shareable-link/).length, 0);
});

test("revoke-share deletes the public link, by id or path", async () => {
  const f = fake({ entries: [entry(5, "a.pdf")] });
  for (const path of ["5", "a.pdf"]) assert.equal((await go("files.revoke-share", { path }, { drime: f.drime })).ok, true);
  assert.equal(f.sent("DELETE", "/file-entries/5/shareable-link").length, 2);
});

test("vault.rm sends nothing without --forever, deleteForever=true with it", async () => {
  const f = fake();
  await go("vault.rm", { ids: "5" }, { drime: f.drime });
  assert.equal(f.calls.length, 0);
  await go("vault.rm", { ids: "5", forever: true }, { drime: f.drime });
  assert.deepEqual(f.calls[0].body, { entryIds: [5], deleteForever: true });
});

test("workspace context is sent wherever it is documented", async () => {
  const f = fake({ entries: [entry(3, "a.zip")], workspaceId: 42 });
  await go("files.move-matching", { query: "a.zip" }, { drime: f.drime });
  await go("files.copy-into", { query: "a.zip" }, { drime: f.drime });
  await go("files.unzip", { id: 3 }, { drime: f.drime });
  await go("account.usage", {}, { drime: f.drime });
  await go("track.stats", { id: 3 }, { drime: f.drime });
  await go("files.rename-safe", { folder: "/", name: "a.zip" }, { drime: f.drime });
  await go("files.dedupe-check", { path: local("a.txt") }, { drime: f.drime });
  for (const path of ["/file-entries/move", "/file-entries/duplicate", "/file-entries/3/extract", "/user/space-usage", "/track/infos/3"]) {
    assert.equal(f.calls.find((c) => c.path === path)?.query.get("workspaceId"), "42", path);
  }
  for (const path of ["/entry/getAvailableName", "/file-entries/hash/check"]) {
    assert.equal(f.calls.find((c) => c.path === path)?.body.workspaceId, 42, path);
  }
});

test("search: \"a OR b\" is one query per term, merged by id, within the limit", async () => {
  const f = fake({ entries: [entry(1, "invoice receipt"), entry(2, "receipt"), entry(3, "other")] });
  const r = await go("files.find", { query: "invoice OR receipt" }, { drime: f.drime });
  assert.deepEqual(f.calls.map((c) => c.query.get("query")), ["invoice", "receipt"]);
  assert.deepEqual((r.result.entries as any[]).map((e) => e.id), [1, 2]);
  const one = await go("files.find", { query: "invoice OR receipt", limit: 1 }, { drime: f.drime });
  assert.equal((one.result.entries as any[]).length, 1);
});

test("index.restore takes the newest backup and never overwrites with junk", async () => {
  const entries = [
    folder(1, ".drime-index"),
    entry(20, "index.json", { parent_id: 1, updated_at: NOW }),
    entry(10, "index.json", { parent_id: 1, updated_at: OLD }),
  ];
  const good = fake({ entries, bytes: new TextEncoder().encode('{"version":1,"entries":[]}') });
  const index = join(root, "deep", "restored.json");
  const r = await go("index.restore", { index }, { drime: good.drime });
  assert.equal(r.ok, true, r.error);
  assert.equal(good.sent("GET", /download/)[0].path, `/file-entries/download/${btoa("20|").replace(/=+$/, "")}`);
  const before = readFileSync(index, "utf8");
  const junk = fake({ entries, bytes: new TextEncoder().encode("<html>") });
  assert.equal((await go("index.restore", { index }, { drime: junk.drime })).ok, false);
  assert.equal(readFileSync(index, "utf8"), before);
});

test("sync.folder keeps the progress made before a failed upload", async () => {
  const dir = mkdtempSync(join(root, "sync-"));
  writeFileSync(join(dir, "a.txt"), "a");
  writeFileSync(join(dir, "b.txt"), "b");
  const index = join(root, "sync.json");
  const f = fake({ failUpload: 2 });
  const r = await go("sync.folder", { local: dir, remote: "R", index }, { drime: f.drime });
  assert.equal(r.ok, false);
  assert.deepEqual((await loadIndex(index)).entries.map((e) => e.path), ["R/a.txt"]);
  assert.equal(f.sent("POST", "/uploads")[0].body.fileHash, createHash("sha256").update("a").digest("hex"));
});

// a folder holding one ordinary file among everything a walk must be careful with
const risky = () => {
  const base = mkdtempSync(join(root, "risky-"));
  const dir = join(base, "chosen");
  const put = (rel: string, content = "x") => {
    mkdirSync(join(base, rel, ".."), { recursive: true });
    writeFileSync(join(base, rel), content);
  };
  put("chosen/ok.txt");
  put("chosen/.env");
  put("chosen/.git/config");
  put("chosen/sub/ID_RSA");
  put("chosen/server.key", "fake pem-style text");
  put("outside/private.txt");
  symlinkSync(join(base, "outside"), join(dir, "linked-dir"));
  symlinkSync(join(base, "outside", "private.txt"), join(dir, "linked-file.txt"));
  symlinkSync(dir, join(dir, "sub", "loop"));
  return { base, dir };
};
const uploaded = (f: ReturnType<typeof fake>) => f.sent("POST", "/uploads").map((c) => (c.body.file as File).name).sort();

test("sync.folder leaves out hidden, key and symlinked files, and says how many", async () => {
  const { base, dir } = risky();
  const index = join(base, "index.json");
  const env = { id: 5, name: ".env", path: "R/.env", parent_id: null, size: 1, type: "env" };
  await saveIndex(index, { version: 1, builtAt: null, lastSync: null, entries: [env], owner: { base: fake().drime.base, userId: 1, workspaceId: 0 } });
  symlinkSync(dir, join(base, "alias")); // the chosen folder may itself be a symlink
  const excluded = { hidden: 2, secret: 2, symlink: 3, unreadable: 0 };
  const dry = await go("sync.folder", { local: dir, remote: "R", index, "dry-run": true }, { drime: fake().drime });
  assert.deepEqual(dry.result.excluded, excluded);
  const f = fake();
  const r = await go("sync.folder", { local: join(base, "alias"), remote: "R", index }, { drime: f.drime });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(uploaded(f), ["ok.txt"]);
  assert.deepEqual(r.result.excluded, excluded);
  assert.deepEqual((await loadIndex(index)).entries.find((e) => e.path === "R/.env"), env);
});

test("sync.folder --include-hidden adds hidden and key files but never follows a symlink", async () => {
  const { base, dir } = risky();
  const f = fake();
  const r = await go("sync.folder", { local: dir, remote: "R", index: join(base, "index.json"), "include-hidden": true }, { drime: f.drime });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(uploaded(f), [".env", "ID_RSA", "config", "ok.txt", "server.key"]);
  assert.deepEqual(r.result.excluded, { hidden: 0, secret: 0, symlink: 3, unreadable: 0 });
});

test("sync.folder uploads a Keynote .key (a zip) but not a private .key", async () => {
  const dir = mkdtempSync(join(root, "keynote-"));
  writeFileSync(join(dir, "talk.key"), "PK fake zip");
  writeFileSync(join(dir, "private.key"), "fake pem-style text");
  const f = fake();
  const r = await go("sync.folder", { local: dir, remote: "R", index: join(dir, "..", "keynote.json") }, { drime: f.drime });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(uploaded(f), ["talk.key"]);
});

test("storage.offload never uploads or trashes a key file or a symlinked outside file", async () => {
  const { base, dir } = risky();
  const old = new Date(Date.now() - 400 * 86_400_000);
  for (const rel of ["chosen/ok.txt", "chosen/sub/ID_RSA", "chosen/server.key", "outside/private.txt"]) utimesSync(join(base, rel), old, old);
  const home = process.env.HOME;
  process.env.HOME = join(base, "home"); // the Trash must be a temporary one
  try {
    assert.equal(homedir(), join(base, "home"));
    mkdirSync(join(homedir(), ".Trash"), { recursive: true });
    const f = fake();
    const r = await go("storage.offload", { local: dir, apply: "true", index: join(base, "index.json") }, { drime: f.drime });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(uploaded(f), ["ok.txt"]);
    assert.deepEqual(r.result.excluded, { hidden: 2, secret: 2, symlink: 3, unreadable: 0 });
    assert.equal(readdirSync(join(homedir(), ".Trash")).length, 1);
    for (const rel of ["chosen/sub/ID_RSA", "chosen/server.key", "chosen/linked-file.txt", "outside/private.txt"]) assert.ok(existsSync(join(base, rel)), rel);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
});

test("drime ui: loopback only, same-origin or extension, no file traversal", async () => {
  const token = "live-test-ui-token";
  const env: Record<string, string | undefined> = { ...process.env, PORT: "0", DRIME_SIMULATE: "1", DRIME_UI_TOKEN: token };
  delete env.DRIME_API_TOKEN;
  delete env.DRIME_TOKEN;
  const server = spawn(process.execPath, [join(import.meta.dirname, "run-ui.ts")], { env, stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      server.stdout.on("data", (d) => resolve(Number(/127\.0\.0\.1:(\d+)/.exec(String(d))?.[1])));
      server.on("exit", (code) => reject(new Error(`ui server exited ${code}`)));
    });
    const call = (path: string, headers: Record<string, string> = {}, body?: string) =>
      new Promise<{ status: number; headers: any; text: string }>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path, method: body === undefined ? "GET" : "POST", headers }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
        });
        req.on("error", reject);
        req.end(body);
      });
    const json = { "content-type": "application/json", "x-drime-ui-token": token };
    const body = JSON.stringify({ id: "account.usage", input: {} });
    assert.equal((await call("/")).status, 200);
    assert.equal((await call("/registry.json")).status, 200);
    for (const path of ["/../package.json", "/%2e%2e/package.json", "/run-ui.ts"]) assert.equal((await call(path)).status, 404, path);
    assert.equal((await call("/run", { ...json, origin: "https://evil.example" }, body)).status, 403);
    assert.equal((await call("/", { host: `evil.example:${port}` })).status, 403);
    assert.equal((await call("/run", { ...json, "content-type": "text/plain" }, body)).status, 415);
    assert.equal((await call("/run", json, "{")).status, 400);
    const ok = await call("/run", { ...json, origin: `http://127.0.0.1:${port}` }, body);
    assert.equal(JSON.parse(ok.text).ok, true, ok.text);
    assert.equal(ok.headers["access-control-allow-origin"], undefined);
    const ext = await call("/run", { ...json, origin: "chrome-extension://abc" }, body);
    assert.equal(ext.headers["access-control-allow-origin"], "chrome-extension://abc");
  } finally {
    server.kill();
  }
});

test("extension popup has no inline script and only reaches the local server", async () => {
  const dir = join(root, "ext");
  await generateExtension(dir);
  const html = readFileSync(join(dir, "popup.html"), "utf8");
  assert.deepEqual(html.match(/<script[^>]*>[^<]*<\/script>/g), ['<script src="popup.js"></script>']);
  assert.match(readFileSync(join(dir, "popup.js"), "utf8"), /__REGISTRY/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).host_permissions, ["http://127.0.0.1:8787/*"]);
});

test("results never serialise raw bytes", () => {
  const bytes = new Uint8Array([104, 105]);
  assert.deepEqual(jsonSafe({ bytes, name: "a" }), { name: "a", bytesBase64: "aGk=" });
  assert.deepEqual(jsonSafe({ bytes, location: "x" }), { location: "x" });
});

test("usage reports the space still available, not a limit", async () => {
  const r = await go("account.usage", {}, { drime: fake().drime });
  assert.deepEqual(r.result.entry, { usedGB: 2, availableGB: 5, used: 2e9, available: 5e9 });
});

test("a file with no date matches neither an age ceiling nor a floor", async () => {
  const f = fake({ entries: [entry(1, "undated", { updated_at: undefined }), entry(2, "new")] });
  const r = await go("storage.star-recent", {}, { drime: f.drime });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(f.sent("POST", "/file-entries/star").map((c) => c.body.entryIds), [["2"]]);
});

test("broadcast-share takes a folder path or id and never shares the root", async () => {
  const f = fake({ entries: [folder(7, "Shared")] });
  for (const dir of ["Shared", "7"]) assert.equal((await go("workspace.broadcast-share", { folder: dir }, { drime: f.drime })).ok, true);
  assert.equal(f.sent("POST", "/file-entries/7/shareable-link").length, 2);
  const none = fake();
  for (const dir of ["/", ""]) assert.match((await go("workspace.broadcast-share", { folder: dir }, { drime: none.drime })).error!, /root/);
  assert.equal(none.calls.length, 0);
});

test("every request any recipe makes is a documented operation", async () => {
  const spec = parseYaml(readFileSync(join(import.meta.dirname, "..", "spec", "drime.openapi.yaml"), "utf8"));
  const ops = Object.entries<any>(spec.paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((m) => ({ method: m.toUpperCase(), re: new RegExp(`^${path.replace(/\{[^}]+\}/g, "[^/]+")}$`) })));
  const entries = [folder(1, "1"), folder(2, "empty"), entry(3, "1.pdf", { file_hash: "s", updated_at: OLD, file_size: 2e8 }), entry(4, "2", { file_hash: "s" })];
  const f = fake({ entries });
  const dir = mkdtempSync(join(root, "all-"));
  writeFileSync(join(dir, "a.txt"), "a");
  const paths: Record<string, string> = { local: dir, path: join(dir, "a.txt") };
  for (const feat of registry) {
    const props = toJsonSchema(feat).properties;
    const input: Record<string, unknown> = {};
    for (const key of Object.keys((feat.args as any).shape)) {
      input[key] = props[key].enum?.[0] ?? (props[key].type === "number" ? 1 : props[key].type === "array" ? [1] : "1");
    }
    if (feat.id === "files.dedupe-check") input.path = paths.path;
    if ("local" in input || props.local) input.local = paths.local;
    if (props.index) input.index = join(dir, "..", `${feat.id}.json`);
    if (props.forever) input.forever = true;
    await run(feat, input, { host: "cli", drime: f.drime, outDir: join(root, "all-out"), confirm: () => true });
  }
  assert.ok(new Set(f.calls.map((c) => `${c.method} ${c.path}`)).size > 30, "the sweep reached the API");
  for (const c of f.calls) {
    const method = c.query.get("_method") ?? c.method; // documented Laravel method spoofing
    assert.ok(ops.some((o) => o.method === method && o.re.test(c.path)), `undocumented: ${method} ${c.path}`);
    assert.doesNotMatch(c.path, /note(?!ification)/i);
  }
  assert.ok(readdirSync(dir).includes("a.txt"), "the sweep never removes local files");
});
