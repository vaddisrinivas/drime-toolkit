// Safety behaviour: who may run features over `drime ui`, and what must never happen
// to the local index or local files. Hermetic: temp HOME, fake fetch, no network.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { byId } from "./registry.ts";
import { run } from "./kernel.ts";
import { createDrime } from "./sdk/index.ts";
import { uiScript } from "./surfaces/ui.ts";
import { loadIndex, saveIndex, walkLocalDir } from "./index-store.ts";

const root = mkdtempSync(join(tmpdir(), "drime-safety-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.HOME = join(root, "home"); // the real ~/.Trash and ~/.drime are never touched
mkdirSync(process.env.HOME);
for (const k of ["DRIME_API_TOKEN", "DRIME_TOKEN", "DRIME_AGENT_TOKEN", "DRIME_INDEX"]) delete process.env[k];

const temp = () => mkdtempSync(join(root, "t-"));
const noPermissions = process.platform === "win32" || process.getuid?.() === 0; // chmod cannot take access away

function fake(backup = '{"version":1,"entries":[]}') {
  const calls: string[] = [];
  let id = 100;
  const impl = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname.replace("/api/v1", "");
    calls.push(`${req.method} ${path}`);
    const json = (j: unknown) => new Response(JSON.stringify(j), { headers: { "content-type": "application/json" } });
    if (path === "/users/me") return json({ user: { id: 1 } });
    if (path.startsWith("/file-entries/download/")) return new Response(backup);
    if (path === "/drive/file-entries") {
      const parent = new URL(req.url).searchParams.get("parentIds");
      const data = parent === "1"
        ? [{ id: 2, name: "index.json", type: "file", parent_id: 1 }]
        : [{ id: 1, name: ".drime-index", type: "folder", parent_id: null }];
      return json({ data, last_page: 1 });
    }
    if (path === "/uploads") return json({ fileEntry: { id: id++, name: "x", type: "file" } });
    if (path === "/folders") return json({ folder: { id: id++, name: "x", type: "folder" } });
    if (path.endsWith("/verify-integrity")) return json({ verified: true });
    return json({ status: "success" });
  }) as typeof fetch;
  return { calls, drime: createDrime({ token: "test", fetch: impl, retryBaseMs: 0, maxRetries: 0 }) };
}

const go = (feature: string, input: Record<string, unknown>, drime = fake().drime) =>
  run(byId(feature)!, input, { host: "cli", requireLive: true, confirm: () => true, drime });

// ---- drime ui ------------------------------------------------------------

const uiEnv = (extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, PORT: "0", DRIME_SIMULATE: "1", ...extra };
  if (!("DRIME_UI_TOKEN" in extra)) delete env.DRIME_UI_TOKEN;
  return env;
};
const uiMain = join(import.meta.dirname, "run-ui.ts");

async function startUi(extra: Record<string, string> = {}) {
  const server = spawn(process.execPath, [uiMain], { env: uiEnv(extra), stdio: ["ignore", "pipe", "inherit"] });
  const banner = await new Promise<string>((resolve, reject) => {
    server.stdout.on("data", (d) => resolve(String(d)));
    server.on("exit", (code) => reject(new Error(`ui server exited ${code}`)));
  });
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(banner)?.[1]);
  const token = /#token=([^\s]+)/.exec(banner)?.[1] ?? "";
  const call = (path: string, headers: Record<string, string> = {}, body?: string, method = body === undefined ? "GET" : "POST") =>
    new Promise<{ status: number; headers: any; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  return { server, port, token, call };
}

const runBody = JSON.stringify({ id: "account.usage", input: {} });
const json = { "content-type": "application/json" };
const extension = { ...json, origin: "moz-extension://someone-else" };

test("drime ui: POST /run needs the session secret; nothing served contains it", async () => {
  const ui = await startUi();
  try {
    assert.match(ui.token, /^[A-Za-z0-9_-]{43}$/, "32 random bytes, in the URL fragment");
    for (const headers of [json, extension, { ...extension, "x-drime-ui-token": "x".repeat(43) }, { ...json, "x-drime-ui-token": "" }]) {
      const res = await ui.call("/run", headers, runBody);
      assert.equal(res.status, 401, res.text);
      assert.deepEqual(Object.keys(JSON.parse(res.text)), ["ok", "error"], "no run result");
    }
    const good = await ui.call("/run", { ...extension, "x-drime-ui-token": ui.token }, runBody);
    assert.equal(good.status, 200);
    assert.equal(JSON.parse(good.text).ok, true, good.text);

    const preflight = await ui.call("/run", extension, undefined, "OPTIONS");
    assert.match(preflight.headers["access-control-allow-headers"], /x-drime-ui-token/);
    const own = await ui.call("/run", { origin: `http://127.0.0.1:${ui.port}` }, undefined, "OPTIONS");
    assert.equal(own.headers["access-control-allow-headers"], undefined);

    for (const path of ["/", "/index.html", "/registry.json"]) assert.ok(!(await ui.call(path)).text.includes(ui.token), path);
  } finally {
    ui.server.kill();
  }
});

test("drime ui: DRIME_UI_TOKEN fixes the secret, and a short one stops the start", async () => {
  const fixed = "a-fixed-secret-0123";
  const ui = await startUi({ DRIME_UI_TOKEN: fixed });
  try {
    assert.equal(ui.token, fixed);
    assert.equal((await ui.call("/run", { ...json, "x-drime-ui-token": fixed }, runBody)).status, 200);
  } finally {
    ui.server.kill();
  }
  const short = spawnSync(process.execPath, [uiMain], { env: uiEnv({ DRIME_UI_TOKEN: "too-short" }), encoding: "utf8", timeout: 10_000 });
  assert.equal(short.status, 1);
  assert.match(short.stderr, /at least 16/);
  assert.equal(short.stdout, "");
});

// just enough of a browser to run the generated page script
function page(host: string, hash: string, status = 200) {
  const sent: any[] = [];
  const replaced: string[] = [];
  const nodes: any[] = [];
  const store = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  const element = () => {
    const kids = new Map<string, any>();
    const on: Record<string, any> = {};
    return {
      on, kids, innerHTML: "", value: "", textContent: "",
      addEventListener: (name: string, fn: any) => void (on[name] = fn),
      querySelector(sel: string) {
        if (!kids.has(sel)) kids.set(sel, element());
        return kids.get(sel);
      },
    };
  };
  const context: any = {
    location: { hash, pathname: "/", search: "" },
    history: { replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) },
    sessionStorage: store(),
    localStorage: store(),
    document: { getElementById: () => ({ appendChild: (n: any) => nodes.push(n) }), createElement: element },
    addEventListener() {},
    confirm: () => true,
    URLSearchParams,
    FormData: class { forEach() {} },
    fetch: async (_url: string, init: any) => (sent.push(init), { status, json: async () => ({ ok: true, result: {} }) }),
  };
  context.window = context;
  runInNewContext(uiScript(host, "/run"), context);
  const card = nodes.find((n) => n.kids.has("form"));
  const submit = () => card.kids.get("form").on.submit({ preventDefault() {} });
  return { context, sent, replaced, nodes, card, submit };
}

test("page: takes the secret from the fragment, hides it, and sends it; 401 is explained", async () => {
  const p = page("daemon", "#token=secret%2Bfrom-the-url");
  await p.submit();
  assert.deepEqual(p.replaced, ["/"]);
  assert.equal(p.sent[0].headers["x-drime-ui-token"], "secret+from-the-url");
  assert.equal(p.context.sessionStorage.getItem("drime-ui-token"), "secret+from-the-url");

  const denied = page("daemon", "", 401);
  await denied.submit();
  assert.match(denied.card.kids.get(".out").textContent, /unauthorized.*#token=/);
});

test("extension popup: a pasted token is kept in localStorage and sent", async () => {
  const p = page("extension", "");
  const field = p.nodes[0];
  assert.match(field.innerHTML, /paste the token printed by drime ui/);
  const input = field.kids.get("input");
  input.value = "  pasted-token-0123456  ";
  input.on.input();
  await p.submit();
  assert.equal(p.sent[0].headers["x-drime-ui-token"], "pasted-token-0123456");
  assert.equal(p.context.localStorage.getItem("drime-ui-token"), "pasted-token-0123456");
});

test("data inlined into the page cannot close the script tag", () => {
  const evil = "</script><img src=x>";
  const script = uiScript("daemon", evil, [{ id: "a", summary: evil, effects: "read", schema: {} }] as any);
  assert.ok(!script.includes("</script>"));
});

// ---- the local index -----------------------------------------------------

test("index: only a missing file is empty; anything unusable is an error and stays as it was", async () => {
  const dir = temp();
  assert.deepEqual((await loadIndex(join(dir, "none.json"))).entries, []);
  const local = temp();
  writeFileSync(join(local, "a.txt"), "a");
  for (const [n, bad] of ["{ truncated", "{}", "null", '{"entries":{}}'].entries()) {
    const index = join(dir, `bad-${n}.json`);
    writeFileSync(index, bad);
    await assert.rejects(loadIndex(index), (e: Error) => e.message.includes(index));
    const f = fake();
    for (const [feature, input] of [
      ["index.status", {}], ["index.find", { query: "a" }], ["index.sync", {}], ["index.backup", {}],
      ["sync.folder", { local, remote: "R" }], ["storage.offload", { local }],
    ] as const) {
      const r = await go(feature, { ...input, index }, f.drime);
      assert.equal(r.ok, false, `${feature} on ${bad}`);
      assert.ok(r.error!.includes(index), r.error);
    }
    assert.deepEqual(f.calls, [], "nothing uploaded, no backup overwritten");
    assert.equal(readFileSync(index, "utf8"), bad);
  }
  await assert.rejects(loadIndex(dir), /cannot be read/);
});

test("index.build and index.restore recover from a corrupt index, keeping the bad file aside", async () => {
  for (const feature of ["index.build", "index.restore"]) {
    const dir = temp();
    const index = join(dir, "index.json");
    writeFileSync(index, "{ truncated");
    const r = await go(feature, { index });
    assert.equal(r.ok, true, r.error);
    await loadIndex(index);
    const aside = readdirSync(dir).filter((n) => n.startsWith("index.json.corrupt-"));
    assert.equal(aside.length, 1, feature);
    assert.equal(readFileSync(join(dir, aside[0]), "utf8"), "{ truncated");
  }
  // a junk backup changes nothing at all
  const dir = temp();
  writeFileSync(join(dir, "index.json"), "{ truncated");
  assert.equal((await go("index.restore", { index: join(dir, "index.json") }, fake("<html>").drime)).ok, false);
  assert.deepEqual(readdirSync(dir), ["index.json"]);
});

const doc = { version: 1 as const, builtAt: null, lastSync: null, entries: [] };

test("saveIndex: replaces by rename, keeps the mode and writes through a symlink", { skip: process.platform === "win32" }, async () => {
  const dir = temp();
  mkdirSync(join(dir, "real"));
  const target = join(dir, "real", "index.json");
  writeFileSync(target, "old");
  chmodSync(target, 0o600);
  const link = join(dir, "link.json");
  symlinkSync(join("real", "index.json"), link);
  const inode = statSync(target).ino;
  await saveIndex(link, doc);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), doc);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.notEqual(statSync(target).ino, inode, "a new file renamed over the old one, not rewritten in place");
  assert.deepEqual(readdirSync(join(dir, "real")), ["index.json"]);
});

test("saveIndex: a failed write removes its temp file", async () => {
  const dir = temp();
  mkdirSync(join(dir, "index.json", "occupied"), { recursive: true });
  await assert.rejects(saveIndex(join(dir, "index.json"), doc));
  assert.deepEqual(readdirSync(dir), ["index.json"]);
});

// ---- walking the local folder ---------------------------------------------

test("sync.folder and storage.offload: a missing folder is an error, not an empty success", async () => {
  const missing = join(temp(), "nope");
  for (const feature of ["sync.folder", "storage.offload"]) {
    const r = await go(feature, { local: missing, remote: "R", index: join(temp(), "i.json") });
    assert.equal(r.ok, false, feature);
    assert.match(r.error!, /folder not found: .*nope/);
  }
});

test("walk: an unreadable subfolder or file is counted and the rest still syncs", { skip: noPermissions }, async () => {
  const dir = temp();
  mkdirSync(join(dir, "locked"));
  writeFileSync(join(dir, "locked", "hidden-away.txt"), "x");
  writeFileSync(join(dir, "secret-mode.txt"), "x");
  writeFileSync(join(dir, "ok.txt"), "x");
  chmodSync(join(dir, "locked"), 0o000);
  chmodSync(join(dir, "secret-mode.txt"), 0o000);
  try {
    assert.deepEqual((await walkLocalDir(dir)).files.map((f) => f.relPath), ["ok.txt"]);
    const r = await go("sync.folder", { local: dir, remote: "R", index: join(temp(), "i.json") });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.result.added, ["R/ok.txt"]);
    assert.equal((r.result.excluded as any).unreadable, 2);
    assert.match(r.log.join("\n"), /skipped 2 unreadable/);
  } finally {
    chmodSync(join(dir, "locked"), 0o700);
  }
});

// ---- the Trash -----------------------------------------------------------

const oldFile = () => {
  const dir = temp();
  const file = join(dir, "old.txt");
  writeFileSync(file, "keep me");
  const then = new Date(Date.now() - 400 * 86_400_000);
  utimesSync(file, then, then);
  return { dir, file };
};

test("storage.offload: without ~/.Trash a purge fails before anything is uploaded", async () => {
  const { dir, file } = oldFile();
  const f = fake();
  const r = await go("storage.offload", { local: dir, apply: "true", index: join(temp(), "i.json") }, f.drime);
  assert.equal(r.ok, false);
  assert.match(r.error!, /no Trash folder/);
  assert.deepEqual(f.calls, []);
  assert.ok(existsSync(file));
});

const crossDevice = async () => {
  throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
};

test("moveToTrash: across volumes it copies, verifies, then removes the original", async () => {
  const { moveToTrash } = await import("./offload.ts");
  const { file } = oldFile();
  const dest = join(temp(), "in-trash.txt");
  await moveToTrash(file, dest, crossDevice as typeof rename);
  assert.equal(readFileSync(dest, "utf8"), "keep me");
  assert.ok(!existsSync(file));
});

test("moveToTrash: any failure keeps the local file", async () => {
  const { moveToTrash } = await import("./offload.ts");
  const { file } = oldFile();
  const taken = join(temp(), "taken.txt");
  writeFileSync(taken, "someone else's");
  await assert.rejects(moveToTrash(file, taken, crossDevice as typeof rename), /EEXIST/);
  assert.equal(readFileSync(taken, "utf8"), "someone else's");
  await assert.rejects(moveToTrash(file, join(temp(), "no", "such", "dir"), crossDevice as typeof rename), /ENOENT/);
  const denied = async () => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  };
  await assert.rejects(moveToTrash(file, join(temp(), "d"), denied as typeof rename), /EPERM/);
  assert.equal(readFileSync(file, "utf8"), "keep me");
});

// ---- whose index is it ----------------------------------------------------

type Who = { user?: number; ws?: number; drive?: any[]; backup?: string; me?: Response };

function account(o: Who = {}) {
  const calls: string[] = [];
  const sent: string[] = []; // the text of each uploaded file
  let id = 100;
  const impl = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const path = u.pathname.replace("/api/v1", "");
    calls.push(`${req.method} ${path}`);
    if (path === "/users/me") return o.me?.clone() ?? Response.json({ user: { id: o.user ?? 1, email: "someone@example.test", display_name: "Some Person" } });
    if (path.startsWith("/file-entries/download/")) return new Response(o.backup);
    if (path === "/drive/file-entries") {
      const parent = u.searchParams.get("parentIds");
      return Response.json({ data: (o.drive ?? []).filter((e) => String(e.parent_id) === String(parent)), last_page: 1 });
    }
    if (path === "/uploads") {
      sent.push(await ((await req.formData()).get("file") as File).text());
      return Response.json({ fileEntry: { id: id++, name: "x", type: "file" } });
    }
    if (path === "/folders") return Response.json({ folder: { id: id++, name: "x", type: "folder" } });
    return Response.json({ status: "success", verified: true });
  }) as typeof fetch;
  const drime = createDrime({ token: "secret-token-value", workspaceId: o.ws, fetch: impl, retryBaseMs: 0, maxRetries: 0 });
  return { calls, sent, drime, uploads: () => calls.filter((c) => c === "POST /uploads").length };
}

const DAY = 86_400_000;
const onDrive = () => [
  { id: 7, name: "R", type: "folder", parent_id: null },
  { id: 8, name: "a.txt", type: "file", parent_id: 7, file_size: 1, updated_at: new Date(Date.now() + DAY).toISOString() },
];
const oneFile = () => {
  const dir = temp();
  writeFileSync(join(dir, "a.txt"), "a");
  return dir;
};
const stale = () => ({
  ...doc,
  entries: [{ id: 5, name: "a.txt", path: "R/a.txt", parent_id: null, size: 1, type: "txt", updated_at: new Date(Date.now() + DAY).toISOString() }],
});
const snapshot = (dir: string) => readdirSync(dir).sort().map((n) => [n, readFileSync(join(dir, n), "utf8")]);
const unownedCopies = (dir: string) => readdirSync(dir).filter((n) => n.startsWith("index.json.unowned-"));
const ok = async (feature: string, input: Record<string, unknown>, drime: ReturnType<typeof account>["drime"]) => {
  const r = await go(feature, input, drime);
  assert.equal(r.ok, true, r.error);
  return r;
};

async function withHome(fn: (drimeDir: string) => Promise<void>) {
  const home = process.env.HOME;
  process.env.HOME = temp();
  try {
    mkdirSync(join(process.env.HOME, ".drime"));
    await fn(join(process.env.HOME, ".drime"));
  } finally {
    process.env.HOME = home;
  }
}

test("index owner: another account or workspace gets its own file and uploads; the first file is untouched", () =>
  withHome(async (dir) => {
    const input = { local: oneFile(), remote: "R" };
    await ok("sync.folder", input, account().drime);
    const first = readFileSync(join(dir, "index.json"), "utf8");
    for (const [who, name] of [[{ user: 2 }, "index.u2-w0.json"], [{ ws: 7 }, "index.u1-w7.json"]] as const) {
      const other = account(who);
      const r = await ok("sync.folder", input, other.drime);
      assert.equal(other.uploads(), 1, name);
      assert.ok(r.log.join("\n").includes(join(dir, name)), "says which file is used");
      assert.equal((await loadIndex(join(dir, name))).entries.length, 1);
      assert.equal(readFileSync(join(dir, "index.json"), "utf8"), first);
    }
    const again = account();
    assert.deepEqual((await ok("sync.folder", input, again.drime)).result.skipped, ["R/a.txt"]);
    assert.deepEqual(again.calls, ["GET /users/me"]);

    const quiet = account({ user: 2 });
    const status = await ok("index.status", {}, quiet.drime);
    assert.deepEqual(status.result.owner, { base: quiet.drime.base, userId: 1, workspaceId: 0 });
    assert.match(status.log.join("\n"), /index\.u1-w7\.json, index\.u2-w0\.json.*--index/);
    const found = await ok("index.find", { query: "a" }, quiet.drime);
    assert.deepEqual(found.result.owner, status.result.owner);
    assert.match(found.log.join("\n"), /--index/);
    assert.deepEqual(quiet.calls, [], "find and status make no API call");

    const saved = readdirSync(dir).map((n) => readFileSync(join(dir, n), "utf8")).join();
    assert.doesNotMatch(saved, /secret-token|example\.test|Some Person/);
  }));

test("index owner: a chosen path that belongs to someone else is an error and stays as it was", async () => {
  const dir = temp();
  const index = join(dir, "index.json");
  const local = oneFile();
  await ok("sync.folder", { local, remote: "R", index }, account().drime);
  const before = snapshot(dir);
  const b = account({ user: 2, backup: '{"version":1,"entries":[]}', drive: [{ id: 1, name: ".drime-index", type: "folder", parent_id: null }] });
  for (const [feature, input] of [
    ["sync.folder", { local, remote: "R" }], ["storage.offload", { local }], ["index.build", {}], ["index.sync", {}], ["index.backup", {}], ["index.restore", {}],
  ] as const) {
    const r = await go(feature, { ...input, index }, b.drime);
    assert.equal(r.ok, false, feature);
    assert.match(r.error!, /belongs to another.*--index/, feature);
    assert.ok(r.error!.includes(index), r.error);
  }
  assert.deepEqual([...new Set(b.calls)], ["GET /users/me"]);
  assert.deepEqual(snapshot(dir), before);
});

test("index owner: unknown owner is re-read from Drive, not trusted, and the old file is kept", async () => {
  // what the old index claims is not on Drive: upload it
  for (const [feature, extra] of [["sync.folder", { remote: "R" }], ["storage.offload", { remote: "R", apply: "true", keepDays: 1 }]] as const) {
    const dir = temp();
    const index = join(dir, "index.json");
    await saveIndex(index, stale());
    const before = readFileSync(index, "utf8");
    const local = oneFile();
    const then = new Date(Date.now() - 40 * DAY);
    utimesSync(join(local, "a.txt"), then, then);
    mkdirSync(join(process.env.HOME!, ".Trash"), { recursive: true });
    const f = account();
    await ok(feature, { ...extra, local, index }, f.drime);
    assert.equal(f.uploads(), 1, feature);
    assert.equal(unownedCopies(dir).length, 1, feature);
    assert.equal(readFileSync(join(dir, unownedCopies(dir)[0]), "utf8"), before);
    assert.equal((await loadIndex(index)).owner?.userId, 1);
  }
  // the file is on Drive: no second upload
  const dir = temp();
  const index = join(dir, "index.json");
  await saveIndex(index, stale());
  const f = account({ drive: onDrive() });
  const r = await ok("sync.folder", { local: oneFile(), remote: "R", index }, f.drime);
  assert.deepEqual(r.result.skipped, ["R/a.txt"]);
  assert.equal(f.uploads(), 0);
  assert.equal((await loadIndex(index)).entries.find((e) => e.path === "R/a.txt")?.id, 8);
});

test("index owner: backup, build and sync set an unowned index aside", async () => {
  for (const feature of ["index.backup", "index.build", "index.sync"]) {
    const dir = temp();
    const index = join(dir, "index.json");
    await saveIndex(index, stale());
    const f = account({ drive: onDrive() });
    const r = await ok(feature, { index }, f.drime);
    const idx = await loadIndex(index);
    assert.deepEqual(idx.entries.map((e) => e.id), [7, 8], feature);
    assert.equal(idx.owner?.userId, 1, feature);
    assert.equal(unownedCopies(dir).length, 1, feature);
    assert.equal(f.calls.filter((c) => c === "GET /users/me").length, 1, "once per run");
    if (feature === "index.sync") assert.match(r.log.join("\n"), /no delta against it[\s\S]*\+2 ~0 -0/);
  }
});

test("index owner: an unowned index with no entries is replaced, nothing set aside", async () => {
  const dir = temp();
  const index = join(dir, "index.json");
  await saveIndex(index, doc);
  await ok("sync.folder", { local: oneFile(), remote: "R", index }, account().drime);
  assert.equal((await loadIndex(index)).owner?.userId, 1);
  assert.deepEqual(readdirSync(dir), ["index.json"]);
});

test("index owner: a dry run over an unowned index changes no file", async () => {
  const dir = temp();
  const index = join(dir, "index.json");
  await saveIndex(index, stale());
  const before = snapshot(dir);
  for (const [feature, input] of [["sync.folder", { remote: "R", "dry-run": true }], ["storage.offload", {}]] as const) {
    const f = account();
    await ok(feature, { ...input, local: oneFile(), index }, f.drime);
    assert.equal(f.uploads(), 0);
    assert.deepEqual(snapshot(dir), before, feature);
  }
});

test("index.restore: another owner's backup is refused; one without an owner stays unowned", async () => {
  const dir = temp();
  const index = join(dir, "index.json");
  await ok("sync.folder", { local: oneFile(), remote: "R", index }, account().drime);
  const before = snapshot(dir);
  const drive = [{ id: 1, name: ".drime-index", type: "folder", parent_id: null }, { id: 2, name: "index.json", type: "file", parent_id: 1 }];
  const theirs = JSON.stringify({ ...doc, owner: { base: account().drime.base, userId: 2, workspaceId: 0 } });
  const r = await go("index.restore", { index }, account({ drive, backup: theirs }).drime);
  assert.equal(r.ok, false);
  assert.match(r.error!, /backup belongs to another/);
  assert.deepEqual(snapshot(dir), before);

  const malformed = JSON.stringify({ ...doc, owner: { base: "x", userId: "1", workspaceId: 0, token: "t" } });
  await ok("index.restore", { index }, account({ drive, backup: malformed }).drime);
  assert.deepEqual(await loadIndex(index), doc);
  assert.doesNotMatch(readFileSync(index, "utf8"), /owner|token/);
});

test("index owner: if the account cannot be identified, nothing is uploaded or written", async () => {
  const local = oneFile();
  for (const me of [Response.json({ message: "nope" }, { status: 401 }), Response.json({ status: "success" })]) {
    for (const [feature, input] of [
      ["sync.folder", { local, remote: "R" }], ["storage.offload", { local }], ["index.build", {}], ["index.sync", {}], ["index.backup", {}], ["index.restore", {}],
    ] as const) {
      const index = join(temp(), "index.json");
      const f = account({ me });
      const r = await go(feature, { ...input, index }, f.drime);
      assert.equal(r.ok, false, feature);
      assert.match(r.error!, /users\/me/, feature);
      assert.deepEqual(f.calls, ["GET /users/me"], feature);
      assert.ok(!existsSync(index));
    }
  }
});

test("a simulated run never writes over an index that has an owner", async () => {
  const dir = temp();
  const index = join(dir, "index.json");
  const local = oneFile();
  await ok("sync.folder", { local, remote: "R", index }, account().drime);
  writeFileSync(join(local, "b.txt"), "b");
  const before = snapshot(dir);
  for (const [feature, input] of [
    ["sync.folder", { local, remote: "R" }], ["storage.offload", { local, apply: "true" }], ["index.build", {}], ["index.sync", {}],
  ] as const) {
    const r = await run(byId(feature)!, { ...input, index }, { host: "cli", confirm: () => true });
    assert.equal(r.ok, false, feature);
    assert.match(r.error!, /simulated run will not write/, feature);
    assert.deepEqual(snapshot(dir), before, feature);
  }
});

test("no index for this account: files already on its Drive are not uploaded, when another account holds index.json", () =>
  withHome(async (dir) => {
    const input = { local: oneFile(), remote: "R" };
    await ok("sync.folder", input, account({ user: 2 }).drime);
    const a = account({ drive: onDrive() });
    assert.deepEqual((await ok("sync.folder", input, a.drime)).result.skipped, ["R/a.txt"]);
    assert.equal(a.uploads(), 0);
    assert.equal((await loadIndex(join(dir, "index.u1-w0.json"))).owner?.userId, 1);
    assert.equal((await loadIndex(join(dir, "index.json"))).owner?.userId, 2);
  }));

test("index.json deleted while a sibling exists: files on Drive are not uploaded again", () =>
  withHome(async (dir) => {
    const input = { local: oneFile(), remote: "R" };
    await ok("sync.folder", input, account().drime);
    await ok("sync.folder", input, account({ user: 2 }).drime);
    rmSync(join(dir, "index.json"));
    const b = account({ user: 2, drive: onDrive() });
    assert.deepEqual((await ok("sync.folder", input, b.drime)).result.skipped, ["R/a.txt"]);
    assert.equal(b.uploads(), 0);
  }));

test("first sync with no index reads Drive: present is skipped, absent is uploaded, a dry run writes nothing", async () => {
  for (const feature of ["sync.folder", "storage.offload"]) {
    const dir = temp();
    const local = oneFile();
    const then = new Date(Date.now() - 40 * DAY);
    utimesSync(join(local, "a.txt"), then, then);
    const input = { local, remote: "R", keepDays: 1, apply: "true", "dry-run": false };
    const there = account({ drive: onDrive() });
    await ok(feature, { ...input, index: join(dir, "there.json") }, there.drime);
    assert.equal(there.uploads(), 0, feature);
    const empty = account();
    await ok(feature, { ...input, index: join(dir, "empty.json") }, empty.drime);
    assert.equal(empty.uploads(), 1, feature);
    await ok(feature, { ...input, apply: "false", "dry-run": true, index: join(dir, "dry.json") }, account().drime);
    assert.deepEqual(readdirSync(dir).sort(), ["empty.json", "there.json"], feature);
  }
});

test("index.backup with no local index saves and uploads what is on Drive", async () => {
  const index = join(temp(), "index.json");
  const f = account({ drive: onDrive() });
  await ok("index.backup", { index }, f.drime);
  const saved = await loadIndex(index);
  assert.deepEqual(saved.entries.map((e) => e.id), [7, 8]);
  assert.deepEqual(JSON.parse(f.sent[0]), saved);
});
