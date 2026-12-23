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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch that retries network errors, 429, 503 and Cloudflare HTML 403s. */
export function retryingFetch(inner: typeof fetch, retryBaseMs = 1000, maxRetries = 5): typeof fetch {
  return async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    for (let attempt = 0; ; attempt++) {
      const backoff = () => sleep(retryBaseMs ? Math.min(retryBaseMs * 2 ** attempt, 30_000) + Math.random() * 300 : 0);
      let res: Response;
      try {
        res = await inner(req.clone());
      } catch (e) {
        if (attempt < maxRetries) { await backoff(); continue; }
        throw e;
      }
      const transient = res.status === 429 || res.status === 503 || res.status === 502;
      const waf = res.status === 403 && (res.headers.get("content-type") ?? "").includes("text/html");
      if ((transient && attempt < maxRetries) || (waf && attempt < 2)) {
        const after = Number(res.headers.get("retry-after"));
        await (Number.isFinite(after) && after > 0 ? sleep(after * 1000) : backoff());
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
  async function request<T = any>(method: string, path: string, opts2: { query?: Record<string, unknown>; body?: unknown; form?: FormData } = {}): Promise<T> {
    const target = url(path, opts2.query);
    const headers: Record<string, string> = { Accept: "application/json", ...auth };
    let body: BodyInit | undefined;
    if (opts2.form) body = opts2.form;
    else if (opts2.body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opts2.body); }
    const res = await doFetch(target, { method, headers, body, redirect: "manual" });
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
    withWorkspace: (id: number) => createDrime({ ...opts, workspaceId: Number(id) || 0 }),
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
      // the docs disagree on the request key spelling (camelCase vs snake_case): send both
      const body: Record<string, unknown> = {};
      if (o.password != null) body.password = o.password;
      if (o.expiresAt != null) body.expiresAt = body.expires_at = o.expiresAt;
      if (o.allowEdit != null) body.allowEdit = body.allow_edit = o.allowEdit;
      if (o.allowDownload != null) body.allowDownload = body.allow_download = o.allowDownload;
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
  return createDrime({ token, base: env.DRIME_BASE || undefined, workspaceId: Number(env.DRIME_WORKSPACE_ID ?? 0) || 0, ...extra });
}
