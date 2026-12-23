// Typed Drime Cloud client. Types are generated from spec/drime.openapi.yaml
// (npm run sdk:gen); this file adds auth, retries, pagination; uploads.ts adds multipart/download/folders.
// Runtime-neutral: works in Node, browsers, extensions and Workers.
export type { paths } from "./schema.d.ts";
import * as up from "./uploads.ts";
export * from "./uploads.ts";

export type DrimeOptions = {
  token?: string;
  base?: string;
  workspaceId?: number;
  fetch?: typeof fetch;
  /** Base delay for exponential backoff; 0 disables waiting (tests). */
  retryBaseMs?: number;
  maxRetries?: number;
};

export class DrimeError extends Error {
  readonly status: number;
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
  constructor(status: number, method: string, url: string, message: string, body?: unknown) {
    super(`Drime ${method} ${url} -> ${status}: ${message}`);
    this.status = status; this.method = method; this.url = url; this.body = body;
  }
}

/** setTimeout that rejects as soon as `signal` aborts. */
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason);
  const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  signal.addEventListener("abort", onAbort, { once: true });
});

/** Longest Retry-After we wait for; a server asking for more gets its response returned instead. */
const MAX_RETRY_AFTER_MS = 60_000;

/** Retry-After in ms (delta-seconds or HTTP-date); undefined when absent, invalid or already past. */
function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = Number.isFinite(Number(value)) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? ms : undefined;
}

/** `idempotent` marks a POST that is safe to repeat; it stays client-side (Request drops unknown keys). */
export type RetryInit = RequestInit & { idempotent?: boolean };

/** Can the server receive this twice without a second effect? Laravel spoofing makes some POSTs a PUT/DELETE. */
async function repeatable(req: Request): Promise<boolean> {
  if (["GET", "HEAD", "OPTIONS", "PUT", "DELETE"].includes(req.method)) return true;
  if (req.method !== "POST") return false;
  const type = req.headers.get("content-type") ?? "";
  let spoofed: unknown = new URL(req.url).searchParams.get("_method");
  // An unreadable body counts as not repeatable.
  if (!spoofed && type.includes("json")) spoofed = await req.clone().json().then((b: any) => b?._method, () => undefined);
  if (!spoofed && type.includes("form")) spoofed = await req.clone().formData().then((f) => f.get("_method"), () => undefined);
  return /^(put|delete)$/i.test(String(spoofed));
}

/**
 * fetch that retries 429, 503 and Cloudflare HTML 403s (the request was not processed), plus network errors
 * and 502 for repeatable requests only: retrying any other POST/PATCH could repeat an upload or invite.
 * Aborting the request's signal stops retries and waits at once.
 */
export function retryingFetch(inner: typeof fetch, retryBaseMs = 1000, maxRetries = 5): typeof fetch {
  return async (input, init?: RetryInit) => {
    const req = new Request(input as RequestInfo, init);
    const safe = async () => init?.idempotent || repeatable(req);
    for (let attempt = 0; ; attempt++) {
      const backoff = () => sleep(retryBaseMs ? Math.min(retryBaseMs * 2 ** attempt, 30_000) + Math.random() * 300 : 0, req.signal);
      let res: Response;
      try {
        res = await inner(req.clone());
      } catch (e) {
        if (!req.signal.aborted && attempt < maxRetries && (await safe())) { await backoff(); continue; }
        throw e;
      }
      const transient = res.status === 429 || res.status === 503 || (res.status === 502 && (await safe()));
      const waf = res.status === 403 && (res.headers.get("content-type") ?? "").includes("text/html");
      if ((transient && attempt < maxRetries) || (waf && attempt < 2)) {
        const after = retryAfterMs(res.headers.get("retry-after"));
        if (after !== undefined && after > MAX_RETRY_AFTER_MS) return res;
        await (after !== undefined ? sleep(after, req.signal) : backoff());
        continue;
      }
      return res;
    }
  };
}

export type FileEntry = {
  id: number;
  name: string;
  type: string;
  hash?: string; // encoded entry id, NOT a content hash
  file_hash?: string | null; // SHA-256 of the content, when known
  file_size?: number;
  mime?: string;
  parent_id?: number | null;
  created_at?: string;
  updated_at?: string;
  deleted_at?: string | null;
  [k: string]: unknown;
};

/** Unset or empty means the personal workspace (0); a typo must not silently mean the same. */
function toWorkspaceId(value: unknown, name: string): number {
  if (value === undefined || value === null || value === "") return 0;
  const id = typeof value === "number" || /^\s*\d+\s*$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isSafeInteger(id) || id < 0) throw new Error(`${name} must be a non-negative integer, got "${value}"`);
  return id;
}

export function createDrime(opts: DrimeOptions = {}) {
  const base = (opts.base ?? "https://app.drime.cloud/api/v1").replace(/\/$/, "");
  const workspaceId = opts.workspaceId ?? 0;
  const auth: Record<string, string> = opts.token ? { Authorization: `Bearer ${opts.token}` } : {};
  const doFetch = retryingFetch(opts.fetch ?? ((...a) => fetch(...a)), opts.retryBaseMs ?? 1000, opts.maxRetries ?? 5);

  const url = (path: string, query?: Record<string, unknown>) => {
    const u = new URL(base + (path.startsWith("/") ? path : `/${path}`));
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) v.forEach((x) => u.searchParams.append(`${k}[]`, String(x)));
      else u.searchParams.set(k, String(v));
    }
    return u.toString();
  };

  /** Untyped JSON call. */
  async function request<T = any>(method: string, path: string, opts2: { query?: Record<string, unknown>; body?: unknown; form?: FormData; idempotent?: boolean; signal?: AbortSignal } = {}): Promise<T> {
    const target = url(path, opts2.query);
    const headers: Record<string, string> = { Accept: "application/json", ...auth };
    let body: BodyInit | undefined;
    if (opts2.form) body = opts2.form;
    else if (opts2.body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opts2.body); }
    const res = await doFetch(target, { method, headers, body, redirect: "manual", signal: opts2.signal, idempotent: opts2.idempotent } as RetryInit);
    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : {}; } catch { json = undefined; }
    if (res.status >= 300 && res.status < 400) throw new DrimeError(res.status, method, target, "redirected (token missing or invalid?)");
    if (!res.ok) throw new DrimeError(res.status, method, target, json?.message ?? text.slice(0, 200) ?? res.statusText, json);
    return (json ?? text) as T;
  }

  /** Iterate every entry of a paginated list endpoint (Laravel-style {data, current_page, last_page}). */
  async function* paginate<T = FileEntry>(path: string, query: Record<string, unknown> = {}, perPage = 100): AsyncGenerator<T> {
    for (let page = 1; ; page++) {
      const j: any = await request("GET", path, { query: { workspaceId, perPage, ...query, page } });
      const items: T[] = Array.isArray(j?.data) ? j.data : Array.isArray(j?.pagination?.data) ? j.pagination.data : [];
      for (const it of items) yield it;
      const last = j?.last_page ?? j?.pagination?.last_page;
      if (!items.length || (last !== undefined ? page >= last : items.length < perPage)) return;
    }
  }

  /** List entries in a folder (parentId omitted = root). */
  const list = (q: { parentId?: number | string; type?: string; query?: string; deletedOnly?: boolean } = {}) =>
    paginate<FileEntry>("/drive/file-entries", {
      parentIds: q.parentId !== undefined ? String(q.parentId) : undefined,
      type: q.type,
      query: q.query,
      deletedOnly: q.deletedOnly ? 1 : undefined,
    });

  /** Simple upload (< ~5 MB recommended; multipart is in uploads.ts). */
  async function upload(data: Blob | Uint8Array | string, name: string, o: { parentId?: number | string; relativePath?: string; mime?: string; fileHash?: string } = {}): Promise<FileEntry> {
    const blob = data instanceof Blob ? data : new Blob([data as BlobPart], { type: o.mime ?? "application/octet-stream" });
    const fd = new FormData();
    fd.append("file", blob, name);
    if (o.parentId !== undefined) fd.append("parentId", String(o.parentId));
    if (o.relativePath) fd.append("relativePath", o.relativePath);
    fd.append("workspaceId", String(workspaceId));
    if (o.fileHash) fd.append("fileHash", o.fileHash);
    const j: any = await request("POST", "/uploads", { form: fd });
    return j?.fileEntry ?? j?.data ?? j;
  }

  const core = { request, paginate, list, upload, url, base, workspaceId, fetch: doFetch, appOrigin: new URL(base).origin, authHeaders: auth };
  return {
    ...core,
    /** A client bound to a DIFFERENT workspace (same token/base/fetch). The constructor
     *  fixes workspaceId, but cross-workspace recipes (provision/report/clone/broadcast)
     *  must target many; this re-binds so list/upload/ensureFolder/space-usage all carry
     *  the right `workspaceId` query param. Cheap: no new auth, shares the retry policy. */
    withWorkspace: (id: number) => createDrime({ ...opts, workspaceId: toWorkspaceId(id, "workspace id") }),
    /** Auto simple/multipart upload (multipart at >= 5 MiB). */
    uploadFile: (data: up.UploadInput, name: string, o?: up.UploadOptions) => up.uploadFile(core, data, name, o),
    /** Download by entry id or hash; returns the streaming Response. */
    download: (idOrHash: number | string, o?: { signal?: AbortSignal }) => up.download(core, idOrHash, o),
    downloadBytes: (idOrHash: number | string, o?: { signal?: AbortSignal }) => up.downloadBytes(core, idOrHash, o),
    /** "a/b/c" -> folder id, creating missing folders. */
    ensureFolder: (path: string, o?: { parentId?: number | null; create?: boolean }) => up.ensureFolder(core, path, o),
    /** Move entries to trash (never deletes forever). */
    trash: (ids: (number | string)[]) => up.trash(core, ids),
    /** Create a public shareable link for an entry; returns the link plus its viewer url. */
    async shareLink(
      entryId: number | string,
      o: { password?: string; expiresAt?: string; allowEdit?: boolean; allowDownload?: boolean } = {},
    ): Promise<{ hash?: string; url?: string; [k: string]: unknown }> {
      if (o.expiresAt != null && !(/^\d{4}-\d{2}-\d{2}/.test(o.expiresAt) && !Number.isNaN(Date.parse(o.expiresAt)))) {
        throw new Error(`expires must be an ISO date (e.g. 2026-12-31), got "${o.expiresAt}"`);
      }
      const body: Record<string, unknown> = {};
      if (o.password != null) body.password = o.password;
      if (o.expiresAt != null) body.expiresAt = o.expiresAt;
      if (o.allowEdit != null) body.allowEdit = o.allowEdit;
      if (o.allowDownload != null) body.allowDownload = o.allowDownload;
      const j: any = await request("POST", `/file-entries/${entryId}/shareable-link`, { body });
      const link = j?.link ?? j?.data ?? j;
      const hash: string | undefined = link?.hash;
      const url = hash ? `${core.appOrigin}/drive/s/${hash}` : undefined;
      // an entry that already has a link gets it back unchanged: never report a weaker link as success
      const ignored = [
        o.expiresAt != null && link?.expires_at === null && "expiry",
        o.password != null && link?.password === null && "password",
        o.allowDownload === false && link?.allow_download === true && "download block",
      ].filter(Boolean);
      if (ignored.length) throw new Error(`share link for entry ${entryId} does not have the requested ${ignored.join(", ")} (it may already have existed): revoke or edit it: ${url}`);
      return { ...link, hash, url };
    },
  };
}

export type Drime = ReturnType<typeof createDrime>;

/** Build a client from DRIME_API_TOKEN (or DRIME_TOKEN) / DRIME_BASE / DRIME_WORKSPACE_ID. */
export function drimeFromEnv(env: Record<string, string | undefined> = (globalThis as any).process?.env ?? {}, extra: DrimeOptions = {}): Drime {
  const token = env.DRIME_API_TOKEN || env.DRIME_TOKEN;
  if (!token && !extra.token) throw new Error("DRIME_API_TOKEN is not set. Create one at app.drime.cloud -> Settings -> Developers.");
  return createDrime({ token, base: env.DRIME_BASE || undefined, workspaceId: toWorkspaceId(env.DRIME_WORKSPACE_ID, "DRIME_WORKSPACE_ID"), ...extra });
}
