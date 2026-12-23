import { test } from "node:test";
import assert from "node:assert/strict";
import { createDrime, MultipartUploadError, MIB, type UploadOptions } from "./index.ts";

const PART = 5 * MIB;
const tick = () => new Promise((r) => setImmediate(r));

/** A Blob that claims `parts` full parts without holding them in memory. */
class Huge extends Blob {
  parts: number;
  constructor(parts: number) { super(); this.parts = parts; }
  override get size() { return this.parts * PART; }
  override slice() { return new Blob(["x"]); }
}

type Stored = { PartNumber: number; ETag: string; Size?: number };
type Fake = {
  stored?: Stored[];
  /** Status for /s3/entries (0 = network error). */
  entries?: number;
  put?: (part: number, signal: AbortSignal) => Promise<Response>;
};

/** In-memory Drime + storage. `log` records every call in order. */
function fake(f: Fake = {}) {
  const log: string[] = [];
  const sizes: number[] = [];
  const drime = createDrime({
    token: "t", retryBaseMs: 0, maxRetries: 2,
    fetch: (async (input: Request) => {
      const path = new URL(input.url).pathname.replace("/api/v1", "");
      if (input.method === "PUT") {
        const part = Number(path.slice(2));
        log.push(`put ${part}`);
        sizes.push((await input.clone().arrayBuffer()).byteLength);
        return f.put ? f.put(part, input.signal) : new Response("", { headers: { etag: `e${part}` } });
      }
      const body: any = await input.json();
      const name = path.split("/").pop()!;
      log.push(name);
      if (name === "batch-sign-part-urls") return Response.json({ urls: body.partNumbers.map((n: number) => ({ partNumber: n, url: `https://s3.example/p${n}`})) });
      if (name === "get-uploaded-parts") return Response.json({ parts: f.stored ?? [] });
      if (name === "entries" && f.entries !== undefined) {
        if (!f.entries) throw new TypeError("network down");
        return new Response("{}", { status: f.entries });
      }
      return Response.json({ key: "k", uploadId: "u", fileEntry: { id: 1 } });
    }) as typeof fetch,
  });
  const count = (name: string) => log.filter((l) => l === name || l.startsWith(`${name} `)).length;
  const upload = (data: Blob | Uint8Array, o: UploadOptions = {}) => drime.uploadFile(data, "a.bin", { mode: "multipart", ...o });
  return { log, sizes, count, upload };
}
const failure = (p: Promise<unknown>): Promise<MultipartUploadError> => p.then(() => assert.fail("expected failure"), (e) => e);
const data = new Uint8Array(2 * PART + 7);
const ids = { key: "k", uploadId: "u" };

test("resume cuts parts with the saved part size", async () => {
  const first = fake({ put: async () => new Response("", { status: 400 }) });
  const err = await failure(first.upload(data, { partSize: PART, keepOnFailure: true }));
  assert.deepEqual(err.resume, { ...ids, partSize: PART, size: data.length });

  const second = fake({ stored: [{ PartNumber: 1, ETag: "e1", Size: PART }] });
  await second.upload(data, { resume: err.resume, partSize: 8 * MIB, concurrency: 1 });
  assert.deepEqual(second.sizes, [PART, 7]);
});

test("resume refuses different data and keeps the upload", async () => {
  const cases: [UploadOptions["resume"], Stored[]][] = [
    [{ ...ids, partSize: PART, size: data.length + 1 }, []],
    [ids, [{ PartNumber: 1, ETag: "e1", Size: PART }]], // old state, stored with another part size
    [ids, [{ PartNumber: 9, ETag: "e9", Size: PART }]],
  ];
  for (const [resume, stored] of cases) {
    const c = fake({ stored });
    const err = await failure(c.upload(data, { resume }));
    assert.ok(err instanceof MultipartUploadError);
    assert.match(err.message, /cannot resume a\.bin/);
    assert.deepEqual(err.resume, resume);
    assert.equal(c.count("abort") + c.count("put") + c.count("complete"), 0);
  }
  const ok = fake({ stored: [{ PartNumber: 1, ETag: "e1", Size: 8 * MIB }] });
  await ok.upload(data, { resume: ids });
  assert.equal(ok.count("put"), 1);
});

test("a failing part stops the other lanes before the upload is aborted", { timeout: 5000 }, async () => {
  const aborted: boolean[] = [];
  const c = fake({
    put: async (part, signal) => {
      if (part === 1) return new Response("boom", { status: 400 });
      for (let i = 0; i < 50; i++) await tick();
      aborted.push(signal.aborted);
      c.log.push(`settled ${part}`);
      return new Response("", { headers: { etag: "e" } });
    },
  });
  const err = await failure(c.upload(new Huge(8), { concurrency: 3 }));
  assert.match(err.message, /part 1 PUT -> 400: boom/);
  for (let i = 0; i < 200; i++) await tick();
  assert.equal(c.count("put"), 3);
  assert.deepEqual(aborted, [true, true]);
  assert.equal(c.log.at(-1), "abort");
});

test("the caller's abort stops all lanes and is reported", { timeout: 5000 }, async () => {
  const ac = new AbortController();
  const c = fake({
    put: async () => {
      ac.abort();
      return new Response("", { headers: { etag: "e" } });
    },
  });
  const err = await failure(c.upload(new Huge(8), { concurrency: 2, signal: ac.signal }));
  assert.equal((err.cause as Error).name, "AbortError");
  assert.ok(c.count("put") <= 2);
  assert.equal(c.count("abort"), 1);
});

test("part URLs are signed a batch at a time, one request shared by all lanes", async () => {
  const c = fake();
  await c.upload(new Huge(250), { partSize: PART, concurrency: 4 });
  const at = c.log.flatMap((l, i) => (l === "batch-sign-part-urls" ? [c.log.slice(0, i).filter((x) => x.startsWith("put ")).length] : []));
  assert.equal(at.length, 3);
  assert.equal(at[0], 0);
  assert.ok(at[1]! >= 97 && at[1]! <= 100, String(at));
  assert.ok(at[2]! >= 197 && at[2]! <= 200, String(at));
  assert.equal(c.count("put"), 250);
});

test("a failed /s3/entries keeps a completed state, and resume only creates the entry", async () => {
  for (const status of [0, 500]) {
    const first = fake({ entries: status });
    const err = await failure(first.upload(data, { partSize: PART }));
    assert.deepEqual(err.resume, { ...ids, partSize: PART, size: data.length, completed: true });
    assert.equal(first.count("entries"), 1, "never repeated automatically");
    assert.equal(first.count("abort"), 0);

    const again = fake({ entries: status });
    const err2 = await failure(again.upload(data, { resume: err.resume }));
    assert.deepEqual(err2.resume, err.resume);
    assert.deepEqual(again.log, ["entries"]);

    const ok = fake();
    assert.equal((await ok.upload(data, { resume: err.resume })).id, 1);
    assert.deepEqual(ok.log, ["entries"]);
  }
});
