import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createDrime, drimeFromEnv, MultipartUploadError, retryingFetch } from "./index.ts";

const U = "https://app.drime.cloud/api/v1/x";
const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.append(k, v);
  return f;
};
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Attempts made for one request when the server answers `status` (0 = network error). */
async function attempts(status: number, init: RequestInit, url = U, headers: Record<string, string> = {}) {
  let n = 0;
  const f = retryingFetch((async (r: Request) => {
    n++;
    await r.arrayBuffer();
    if (!status) throw new TypeError("network down");
    return new Response("", { status, headers });
  }) as typeof fetch, 0, 2);
  if (status) assert.equal((await f(url, init)).status, status);
  else await assert.rejects(f(url, init), /network down/);
  return n;
}

test("repeatable requests retry network errors and 502", async () => {
  const repeatable: [RequestInit, string?][] = [
    [{ method: "GET" }],
    [{ method: "HEAD" }],
    [{ method: "OPTIONS" }],
    [{ method: "PUT", body: "x" }],
    [{ method: "DELETE" }],
    [{ method: "POST" }, `${U}?_method=DELETE`],
    [{ method: "POST" }, `${U}?_method=put`],
    [json("POST", { _method: "PUT" })],
    [{ method: "POST", body: form({ _method: "DELETE" }) }],
    [{ method: "POST", body: new URLSearchParams({ _method: "PUT" }) }],
  ];
  for (const [init, url] of repeatable) for (const status of [0, 502]) assert.equal(await attempts(status, init, url), 3, `${status} ${init.method} ${url ?? ""}`);
});

test("other POST and PATCH are not retried on network errors or 502", async () => {
  const once: [RequestInit, string?][] = [
    [{ method: "POST" }],
    [json("POST", { email: "a@b.example" })],
    [{ method: "POST", body: form({ file: "x" }) }],
    [{ method: "PATCH", body: "x" }],
    [{ method: "POST" }, `${U}?_method=PATCH`],
    [{ method: "POST", headers: { "Content-Type": "application/json" }, body: "not json" }],
  ];
  for (const [init, url] of once) for (const status of [0, 502]) assert.equal(await attempts(status, init, url), 1, `${status} ${init.method} ${url ?? ""}`);
});

test("unprocessed responses (429, 503, Cloudflare HTML 403) still retry any method", async () => {
  for (const method of ["POST", "PATCH"]) {
    assert.equal(await attempts(429, { method }), 3);
    assert.equal(await attempts(503, { method }), 3);
    assert.equal(await attempts(403, { method }, U, { "content-type": "text/html" }), 3);
  }
});

/** Client whose `path` route always answers `status` (0 = network error); every other route succeeds. */
function failing(path: string, status: number) {
  const seen: { path: string; body: string; headers: string }[] = [];
  const drime = createDrime({
    token: "t", retryBaseMs: 0, maxRetries: 2,
    fetch: (async (input: Request | string, init?: RequestInit) => {
      const req = new Request(input, init);
      const p = new URL(req.url).pathname.replace("/api/v1", "");
      let headers = "";
      req.headers.forEach((_, name) => { headers += `${name},`; });
      seen.push({ path: p, body: req.method === "POST" ? await req.text() : "", headers });
      if (p === path) {
        if (!status) throw new TypeError("network down");
        return new Response("{}", { status });
      }
      if (req.method === "PUT") return new Response("", { headers: { etag: "e" } });
      return Response.json({ key: "k", uploadId: "u", urls: [{ partNumber: 1, url: "https://s3.example/p1" }], parts: [] });
    }) as typeof fetch,
  });
  return { drime, seen, hits: (p: string) => seen.filter((c) => c.path === p).length };
}
const upload = (d: ReturnType<typeof failing>["drime"], o = {}) => d.uploadFile("x", "a.bin", { mode: "multipart", ...o }).then(() => assert.fail("expected failure"), (e) => e);

test("repeat-safe upload and trash POSTs retry on network errors and 502, sending nothing extra", async () => {
  for (const status of [0, 502]) {
    const sign = failing("/s3/multipart/batch-sign-part-urls", status);
    await upload(sign.drime);
    assert.equal(sign.hits("/s3/multipart/batch-sign-part-urls"), 3);

    const parts = failing("/s3/multipart/get-uploaded-parts", status);
    await upload(parts.drime, { resume: { key: "k", uploadId: "u" } });
    assert.equal(parts.hits("/s3/multipart/get-uploaded-parts"), 3);
    assert.equal(parts.hits("/s3/multipart/abort"), 1);

    const abort = failing("/s3/multipart/abort", status);
    await assert.rejects(abort.drime.request("POST", "/s3/multipart/abort", { body: {} }));
    assert.equal(abort.hits("/s3/multipart/abort"), 1, "plain request() does not opt in");

    const aborting = failing("/s3/multipart/abort", status);
    const { abortMultipart } = await import("./uploads.ts");
    await assert.rejects(abortMultipart(aborting.drime, { key: "k", uploadId: "u" }));
    assert.equal(aborting.hits("/s3/multipart/abort"), 3);

    const trash = failing("/file-entries/delete", status);
    await assert.rejects(trash.drime.trash([1]));
    assert.equal(trash.hits("/file-entries/delete"), 3);
    for (const c of trash.seen) assert.doesNotMatch(c.body + c.headers, /idempotent/i);
  }
});

test("creating calls are still sent once", async () => {
  for (const status of [0, 502]) {
    const simple = failing("/uploads", status);
    await assert.rejects(simple.drime.upload("x", "a"));
    assert.equal(simple.hits("/uploads"), 1);
    const entry = failing("/s3/entries", status);
    await upload(entry.drime);
    assert.equal(entry.hits("/s3/entries"), 1);
  }
});

test("an ambiguous multipart complete is sent once and kept for resume, not aborted", async () => {
  for (const status of [0, 502, 422]) {
    const c = failing("/s3/multipart/complete", status);
    const err = await upload(c.drime);
    assert.ok(err instanceof MultipartUploadError);
    assert.equal(c.hits("/s3/multipart/complete"), 1);
    assert.equal(c.hits("/s3/multipart/abort"), status === 422 ? 1 : 0, String(status));
    assert.deepEqual(err.resume, status === 422 ? undefined : { key: "k", uploadId: "u", partSize: 8 * 1024 * 1024, size: 1 });
  }
});

const AFTER_HOUR = () => new Date(Date.now() + 3_600_000).toUTCString();

test("an aborted request is not retried", async () => {
  const ac = new AbortController();
  let n = 0;
  const f = retryingFetch((async () => {
    n++;
    ac.abort();
    throw ac.signal.reason;
  }) as typeof fetch, 0, 3);
  await assert.rejects(f(U, { signal: ac.signal }), { name: "AbortError" });
  assert.equal(n, 1);
});

test("abort during backoff or Retry-After rejects promptly and sends nothing more", { timeout: 5000 }, async () => {
  for (const headers of [{}, { "retry-after": "30" }] as Record<string, string>[]) {
    const ac = new AbortController();
    let n = 0;
    const f = retryingFetch((async () => {
      n++;
      setImmediate(() => ac.abort());
      return new Response("", { status: 503, headers });
    }) as typeof fetch, 30_000, 3);
    await assert.rejects(f(U, { signal: ac.signal }), { name: "AbortError" });
    assert.equal(n, 1);
  }
});

test("Retry-After above 60 s returns the response instead of waiting", { timeout: 5000 }, async () => {
  for (const after of ["3600", AFTER_HOUR()]) assert.equal(await attempts(429, { method: "GET" }, U, { "retry-after": after }), 1, after);
});

test("an HTTP-date Retry-After is waited for", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  let n = 0;
  const f = retryingFetch((async () => new Response("", ++n === 1 ? { status: 429, headers: { "retry-after": new Date(30_000).toUTCString() } } : {})) as typeof fetch, 0, 2);
  const done = f(U);
  await flush();
  t.mock.timers.tick(29_000);
  await flush();
  assert.equal(n, 1);
  t.mock.timers.tick(1000);
  assert.equal((await done).status, 200);
  assert.equal(n, 2);
});

test("POST /uploads is sent exactly once when the network fails", async () => {
  let n = 0;
  const drime = createDrime({ token: "t", retryBaseMs: 0, fetch: (async () => { n++; throw new TypeError("network down"); }) as typeof fetch });
  await assert.rejects(drime.upload("x", "a"), /network down/);
  assert.equal(n, 1);
});

test("a mistyped workspace id is an error, not the personal workspace", () => {
  const env = (id?: string) => drimeFromEnv({ DRIME_API_TOKEN: "t", DRIME_WORKSPACE_ID: id }).workspaceId;
  assert.deepEqual([env(), env(""), env("0"), env("42")], [0, 0, 0, 42]);
  for (const bad of ["abc", "12a", "-1", "1.5", " ", "1e3"]) assert.throws(() => env(bad), /DRIME_WORKSPACE_ID must be a non-negative integer/, bad);
  const drime = createDrime();
  assert.equal(drime.withWorkspace(7).workspaceId, 7);
  for (const bad of [NaN, -1, 1.5]) assert.throws(() => drime.withWorkspace(bad), /workspace id must be/);
});

test("the CLI prints a bad setting plainly when a token is set, and leaves a missing token to the kernel", () => {
  const cli = (env: Record<string, string>) =>
    spawnSync(process.execPath, [fileURLToPath(new URL("../run-cli.ts", import.meta.url)), "storage", "list", "/"], {
      // only these variables, and a closed local port: nothing can reach the real API
      env: { DRIME_BASE: "http://127.0.0.1:1", DRIME_WORKSPACE_ID: "abc", ...env },
      encoding: "utf8",
      timeout: 20_000,
    });
  const bad = cli({ DRIME_API_TOKEN: "fake" });
  assert.equal(bad.status, 1);
  assert.equal(bad.stderr.trim(), 'DRIME_WORKSPACE_ID must be a non-negative integer, got "abc"');
  assert.equal(bad.stdout, "");
  const none = cli({});
  assert.equal(none.status, 1);
  assert.match(none.stdout, /DRIME_API_TOKEN/);
});
