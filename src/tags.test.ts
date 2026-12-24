// Tag sidecar: behaviour only, temp files, a fake Drive.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type RunOpts } from "./kernel.ts";
import { byId } from "./registry.ts";
import { saveIndex, type IndexFile } from "./index-store.ts";
import { liveTags, loadTags, mergeTags, saveTags, tagsPathFor, type TagFile } from "./tag-store.ts";
import { createDrime } from "./sdk/index.ts";

for (const k of ["DRIME_API_TOKEN", "DRIME_TOKEN", "DRIME_AGENT_TOKEN", "DRIME_INDEX"]) delete process.env[k];

const e = (id: number, path: string, extra = {}) => ({ id, name: path.split("/").pop()!, path, parent_id: null, size: 1, type: "file", ...extra });
const go = async (id: string, input: Record<string, unknown>, o: Partial<RunOpts> = {}) => {
  const r = await run(byId(id)!, input, { host: "cli", confirm: () => true, ...o });
  return r as typeof r & { payload?: any };
};
async function setup(entries: IndexFile["entries"]) {
  const index = join(mkdtempSync(join(tmpdir(), "drime-tags-")), "index.json");
  const doc: IndexFile = { version: 1, builtAt: null, lastSync: null, entries };
  await saveIndex(index, doc);
  return { index, doc };
}
const found = async (index: string, tag?: string) => {
  const r: any = await go("tags.find", { index, ...(tag && { tag }) });
  assert.equal(r.ok, true, r.error);
  return (r.result ?? r.payload).entries.map((x: any) => [x.path, x.tags]);
};

test("add, find, remove; an exact path wins over search; native tags show too", async () => {
  const { index } = await setup([e(1, "a.pdf"), e(2, "old/a.pdf"), e(3, "n.txt", { tags: ["drime"] })]);
  assert.equal((await go("tags.add", { query: "a.pdf", tags: ["x", "y"], index })).ok, true);
  assert.deepEqual(await found(index), [["a.pdf", ["x", "y"]], ["n.txt", ["drime"]]]);
  await go("tags.remove", { query: "a.pdf", tags: ["y"], index });
  assert.deepEqual(await found(index, "x"), [["a.pdf", ["x"]]]);
  assert.deepEqual(await found(index, "y"), []);
});

test("tags follow a rename by id and a re-upload by path, and outlive an index rebuild", async () => {
  const { index, doc } = await setup([e(1, "a.pdf"), e(2, "b.pdf")]);
  await go("tags.add", { query: "*.pdf", tags: ["k"], index });
  await saveIndex(index, { ...doc, entries: [e(1, "moved/a2.pdf"), e(9, "b.pdf")] });
  assert.deepEqual(await found(index, "k"), [["moved/a2.pdf", ["k"]], ["b.pdf", ["k"]]]);
  await go("tags.remove", { query: "b.pdf", tags: ["k"], index });
  assert.deepEqual(await found(index, "k"), [["moved/a2.pdf", ["k"]]]);
});

test("merge: tags from two machines are both kept; the newer change to one tag wins", () => {
  const f = (tags: TagFile["files"][string]["tags"]): TagFile => ({ version: 1, files: { "1": { path: "a", tags } } });
  const a = f({ x: { at: "2026-01-01" }, mine: { at: "2026-01-01" } });
  const b = f({ x: { at: "2026-02-01", off: true }, theirs: { at: "2026-01-01" } });
  for (const m of [mergeTags(a, b), mergeTags(b, a)]) assert.deepEqual(liveTags(m.files["1"]!), ["mine", "theirs"]);
});

test("sync merges every remote copy, pushes once, then trashes what it read", async () => {
  const { index } = await setup([e(1, "a"), e(2, "b")]);
  const rec = (tag: string) => ({ path: "?", tags: { [tag]: { at: "2026-01-01T00:00:00.000Z" } } });
  await saveTags(tagsPathFor(index), { version: 1, files: { "1": rec("mine") } });
  const remote: Record<number, TagFile> = { 10: { version: 1, files: { "2": rec("theirs") } }, 11: { version: 1, files: {} } };
  const calls: string[] = [];
  let pushed: TagFile | undefined;
  const json = (j: unknown) => new Response(JSON.stringify(j), { headers: { "content-type": "application/json" } });
  const impl = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const path = u.pathname.replace("/api/v1", "");
    calls.push(`${req.method} ${path}`);
    if (path === "/users/me") return json({ user: { id: 1 } });
    if (path === "/drive/file-entries") {
      const parent = u.searchParams.get("parentIds");
      const data = parent === "5"
        ? [{ id: 10, name: "tags.json", type: "file" }, { id: 11, name: "tags (1).json", type: "file" }, { id: 12, name: "index.json", type: "file" }]
        : [{ id: 5, name: ".drime-index", type: "folder" }];
      return json({ data, last_page: 1 });
    }
    // download URLs carry the entry hash: base64 of "<id>|"
    const dl = /download\/([^/]+)$/.exec(path);
    if (dl) return json(remote[parseInt(atob(dl[1]!), 10)]);
    if (path === "/uploads") {
      pushed = JSON.parse(await ((await req.formData()).get("file") as File).text());
      return json({ fileEntry: { id: 13, name: "tags.json" } });
    }
    return json({ status: "success" });
  }) as typeof fetch;
  const drime = createDrime({ token: "test", fetch: impl, retryBaseMs: 0, maxRetries: 0 });
  const r = await go("tags.sync", { index }, { drime });
  assert.equal(r.ok, true, `${r.error} ${calls.join(" | ")}`);
  assert.deepEqual(Object.keys(pushed!.files).sort(), ["1", "2"]);
  assert.deepEqual(Object.keys((await loadTags(tagsPathFor(index))).files).sort(), ["1", "2"]);
  assert.ok(calls.indexOf("POST /uploads") < calls.indexOf("POST /file-entries/delete"), calls.join(" | "));
  assert.ok(!readFileSync(index, "utf8").includes("mine"), "tags never go into the index");
});
