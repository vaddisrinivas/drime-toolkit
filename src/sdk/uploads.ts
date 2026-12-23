// Large-file uploads, downloads and folder helpers for Drime Cloud.
//
// Multipart flow ported from (both MIT):
//   - essare/drime-s3  src/drime/multipart-upload.ts  (create -> batch-sign -> PUT parts -> complete -> s3/entries, abort on failure)
//   - rclone           backend/drime/drime.go          (folder create/list, trash via /file-entries/delete)
// Runtime-neutral: uses only fetch, Blob and WebCrypto-free primitives.
import type { FileEntry } from "./index.ts";

/** Subset of the client these helpers need (keeps this file free of a runtime import cycle). */
export type DrimeCore = {
  request<T = any>(method: string, path: string, o?: { query?: Record<string, unknown>; body?: unknown; form?: FormData; idempotent?: boolean; signal?: AbortSignal }): Promise<T>;
  paginate<T = FileEntry>(path: string, query?: Record<string, unknown>, perPage?: number): AsyncGenerator<T>;
  upload(data: Blob | Uint8Array | string, name: string, o?: { parentId?: number | string; relativePath?: string; mime?: string; fileHash?: string }): Promise<FileEntry>;
  url(path: string, query?: Record<string, unknown>): string;
  fetch: typeof fetch;
  workspaceId: number;
  /** Bearer header for raw fetches (download). */
  authHeaders?: Record<string, string>;
};

export const MIB = 1024 * 1024;
/** Drime's documented switch point between simple and multipart uploads (5 MiB). */
export const MULTIPART_THRESHOLD = 5 * MIB;
const MIN_PART = 5 * MIB; // S3 minimum for every part but the last
const MAX_PARTS = 10_000;
const SIGN_BATCH = 100;

export type UploadInput = Blob | Uint8Array | ArrayBuffer | string;

export type UploadOptions = {
  parentId?: number | string | null;
  /** "folder/sub/name.ext": Drime auto-creates folders (parentId is then ignored). */
  relativePath?: string;
  mime?: string;
  /** SHA-256 hex of the content, stored by Drime for dedupe and integrity checks. */
  fileHash?: string;
  /** Bytes per part (>= 5 MiB). Default 8 MiB. */
  partSize?: number;
  /** Parallel part PUTs. Default 4 (Drime recommends <= 8). */
  concurrency?: number;
  /** Force a path: "simple" (/uploads) or "multipart" (/s3/multipart/*). Default: auto at 5 MiB. */
  mode?: "auto" | "simple" | "multipart";
  /** Resume an interrupted multipart upload (from MultipartUploadError.resume). */
  resume?: MultipartResume;
  /** On failure keep the S3 upload alive so it can be resumed (default false: abort). */
  keepOnFailure?: boolean;
  onProgress?: (p: { uploadedBytes: number; totalBytes: number; part?: number }) => void;
  signal?: AbortSignal;
};

/** What a later call needs to continue a kept upload. Store it whole. */
export type MultipartResume = {
  key: string;
  uploadId: string;
  /** Part size and total size of the original call; absent in states saved by older versions. */
  partSize?: number;
  size?: number;
  /** The parts are already assembled; only the file entry is missing. */
  completed?: boolean;
};

export class MultipartUploadError extends Error {
  readonly resume?: MultipartResume;
  override readonly cause?: unknown;
  constructor(message: string, cause: unknown, resume?: MultipartResume) {
    super(message);
    this.cause = cause;
    this.resume = resume;
  }
}

const toBlob = (data: UploadInput, mime: string): Blob =>
  data instanceof Blob ? data : new Blob([data as BlobPart], { type: mime });

const extOf = (name: string) => (/\.([^./]+)$/.exec(name)?.[1] ?? "").toLowerCase();

/** Upload anything; picks /uploads below 5 MiB and S3 multipart at or above. */
export async function uploadFile(drime: DrimeCore, data: UploadInput, name: string, o: UploadOptions = {}): Promise<FileEntry> {
  const mime = o.mime ?? ((data instanceof Blob && data.type) || "application/octet-stream");
  const blob = toBlob(data, mime);
  const mode = o.mode ?? "auto";
  if (mode === "simple" || (mode === "auto" && blob.size < MULTIPART_THRESHOLD && !o.resume)) {
    return drime.upload(blob, name, { parentId: o.parentId ?? undefined, relativePath: o.relativePath, mime, fileHash: o.fileHash });
  }
  return multipartUpload(drime, blob, name, { ...o, mime });
}

/** S3 multipart upload: create, batch-sign, PUT parts concurrently, complete, create entry. Aborts on failure. */
export async function multipartUpload(drime: DrimeCore, data: UploadInput, name: string, o: UploadOptions = {}): Promise<FileEntry> {
  const mime = o.mime ?? ((data instanceof Blob && data.type) || "application/octet-stream");
  const blob = toBlob(data, mime);
  const size = blob.size;
  if (size <= 0) throw new Error("multipartUpload: empty file (use simple upload)");
  const mismatch = (why: string) =>
    new MultipartUploadError(`cannot resume ${name}: ${why}; the kept upload was not aborted`, undefined, o.resume);
  if (o.resume?.size !== undefined && o.resume.size !== size) throw mismatch(`it was started for ${o.resume.size} bytes, this data is ${size}`);
  // A resumed upload must be cut exactly like the parts already stored.
  let partSize = o.resume?.partSize ?? Math.max(MIN_PART, o.partSize ?? 8 * MIB);
  if (Math.ceil(size / partSize) > MAX_PARTS) partSize = Math.ceil(size / MAX_PARTS);
  const partCount = Math.ceil(size / partSize);
  const extension = extOf(name);
  const parentId = o.parentId === undefined || o.parentId === null ? null : Number(o.parentId);
  const workspaceId = drime.workspaceId;

  let key: string, uploadId: string;
  if (o.resume) ({ key, uploadId } = o.resume);
  else {
    const c = await drime.request<{ key: string; uploadId: string }>("POST", "/s3/multipart/create", {
      body: { filename: name, mime, size, extension, relativePath: o.relativePath ?? "", workspaceId, parentId },
    });
    key = c.key; uploadId = c.uploadId;
    if (!key || !uploadId) throw new Error(`multipart create returned no key/uploadId: ${JSON.stringify(c).slice(0, 200)}`);
  }
  const ids = { key, uploadId };
  let state: MultipartResume = o.resume ?? { ...ids, partSize, size };
  let keep = o.keepOnFailure ?? false;

  try {
    if (!state.completed) {
      const etags = new Map<number, string>();
      if (o.resume) {
        const stored = await getUploadedParts(drime, ids);
        // Old states carry no sizes, so compare what storage holds with what this call would send.
        const wrong = stored.find((p) => p.Size !== undefined && Number(p.Size) !== Math.min(partSize, size - (p.PartNumber - 1) * partSize));
        if (wrong) {
          keep = true;
          throw mismatch(`stored part ${wrong.PartNumber} is ${wrong.Size} bytes, which does not fit this data and part size ${partSize}`);
        }
        if (stored.every((p) => p.Size !== undefined)) state = { ...state, partSize, size };
        for (const p of stored) etags.set(p.PartNumber, p.ETag);
      }
      const todo = Array.from({ length: partCount }, (_, i) => i + 1).filter((n) => !etags.has(n));
      let uploaded = [...etags.keys()].reduce((s, n) => s + Math.min(partSize, size - (n - 1) * partSize), 0);

      // The first failing lane stops the others (as does the caller's signal).
      const stop = new AbortController();
      const onAbort = () => stop.abort(o.signal?.reason);
      if (o.signal?.aborted) onAbort();
      o.signal?.addEventListener("abort", onAbort, { once: true });

      // URLs expire, so sign a batch only when a lane needs it; lanes share the request in flight.
      const urls = new Map<number, string>();
      let signed = 0; // entries of `todo` covered so far
      let signing: Promise<void> | undefined;
      const signNext = () => (signing ??= (async () => {
        const partNumbers = todo.slice(signed, signed + SIGN_BATCH);
        const r = await drime.request<{ urls: { partNumber: number; url: string }[] }>("POST", "/s3/multipart/batch-sign-part-urls", { body: { ...ids, partNumbers }, idempotent: true, signal: stop.signal });
        for (const u of r.urls ?? []) urls.set(Number(u.partNumber), u.url);
        signed += partNumbers.length;
      })().finally(() => { signing = undefined; }));

      let cursor = 0;
      const sendParts = async () => {
        for (;;) {
          stop.signal.throwIfAborted();
          const i = cursor++;
          const pn = todo[i];
          if (pn === undefined) return;
          while (i >= signed) await signNext();
          const url = urls.get(pn);
          if (!url) throw new Error(`no signed URL for part ${pn}`);
          const start = (pn - 1) * partSize;
          const chunk = blob.slice(start, Math.min(start + partSize, size));
          const res = await drime.fetch(url, { method: "PUT", body: chunk, signal: stop.signal });
          if (!res.ok) throw new Error(`part ${pn} PUT -> ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
          await res.body?.cancel().catch(() => {});
          const etag = res.headers.get("etag");
          if (!etag) throw new Error(`part ${pn}: storage returned no ETag (browser CORS must expose ETag)`);
          etags.set(pn, `"${etag.replace(/^"+|"+$/g, "")}"`);
          uploaded += chunk.size;
          o.onProgress?.({ uploadedBytes: uploaded, totalBytes: size, part: pn });
        }
      };
      // Lanes never reject, so every one has settled before we abort the upload; `failure` is the first error.
      let failure: { error: unknown } | undefined;
      const lane = () => sendParts().catch((error) => { failure ??= { error }; stop.abort(); });
      await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 4, Math.max(1, todo.length)) }, lane));
      o.signal?.removeEventListener("abort", onAbort);
      if (failure) throw failure.error;

      const parts = [...etags.entries()].sort((a, b) => a[0] - b[0]).map(([PartNumber, ETag]) => ({ PartNumber, ETag }));
      await drime.request("POST", "/s3/multipart/complete", { body: { ...ids, parts } }).catch((e) => {
        // No response or a 502: the server may have completed it, so keep it (resumable) instead of aborting.
        if (e?.status === undefined || e.status === 502) keep = true;
        throw e;
      });
      state = { ...state, size, completed: true };
    }

    // Never repeated automatically: a lost response could mean the entry already exists.
    const j: any = await drime.request("POST", "/s3/entries", {
      body: {
        filename: key.split("/").pop(),
        size,
        clientName: name,
        clientMime: mime,
        clientExtension: extension,
        parentId,
        relativePath: o.relativePath ?? "",
        workspaceId,
        fileHash: o.fileHash,
      },
    });
    return j?.fileEntry ?? j?.data ?? j;
  } catch (e) {
    // Once the parts are assembled there is nothing to abort, and resuming only has to create the entry.
    if (state.completed) keep = true;
    else if (!keep) await abortMultipart(drime, ids).catch(() => {});
    if (e instanceof MultipartUploadError) throw e;
    throw new MultipartUploadError(`multipart upload of ${name} failed: ${(e as Error)?.message ?? e}`, e, keep ? state : undefined);
  }
}

export async function getUploadedParts(drime: DrimeCore, ids: { key: string; uploadId: string }) {
  const r = await drime.request<{ parts?: { PartNumber: number; ETag: string; Size?: number }[] }>("POST", "/s3/multipart/get-uploaded-parts", { body: ids, idempotent: true });
  return r.parts ?? [];
}

export const abortMultipart = (drime: DrimeCore, ids: { key: string; uploadId: string }) =>
  drime.request("POST", "/s3/multipart/abort", { body: ids, idempotent: true });

/** Drime entry hash = base64url-ish of "<id>|" without padding (e.g. 488163222 -> NDg4MTYzMjIyfA). */
export const entryHash = (id: number | string) => btoa(`${id}|`).replace(/=+$/, "");

/** Stream a file (or zipped folder) by entry id or hash. Returns the raw Response (ok-checked). */
export async function download(drime: DrimeCore, idOrHash: number | string, o: { signal?: AbortSignal } = {}): Promise<Response> {
  const hash = typeof idOrHash === "number" || /^\d+$/.test(idOrHash) ? entryHash(idOrHash) : idOrHash;
  const res = await drime.fetch(drime.url(`/file-entries/download/${encodeURIComponent(hash)}`, { workspaceId: drime.workspaceId }), {
    headers: drime.authHeaders ?? {},
    signal: o.signal,
  });
  if (!res.ok) throw new Error(`download ${idOrHash} -> ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return res;
}

export async function downloadBytes(drime: DrimeCore, idOrHash: number | string, o: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
  return new Uint8Array(await (await download(drime, idOrHash, o)).arrayBuffer());
}


/** Find a child folder by exact name (parentId null = root). */
export async function findFolder(drime: DrimeCore, name: string, parentId: number | null = null): Promise<FileEntry | undefined> {
  const q: Record<string, unknown> = { type: "folder", parentIds: parentId === null ? undefined : String(parentId) };
  for await (const e of drime.paginate<FileEntry>("/drive/file-entries", q)) {
    if (e.type === "folder" && e.name === name && (e.parent_id ?? null) === parentId) return e;
  }
  return undefined;
}

export async function createFolder(drime: DrimeCore, name: string, parentId: number | null = null): Promise<FileEntry> {
  const j: any = await drime.request("POST", "/folders", { query: { workspaceId: drime.workspaceId }, body: { name, parentId } });
  return j?.folder ?? j?.fileEntry ?? j;
}

/** Resolve "a/b/c" to a folder id, creating missing segments. Returns the leaf folder id. */
export async function ensureFolder(drime: DrimeCore, path: string, o: { parentId?: number | null; create?: boolean } = {}): Promise<number> {
  let parent: number | null = o.parentId ?? null;
  for (const seg of path.split("/").map((s) => s.trim()).filter(Boolean)) {
    const hit = await findFolder(drime, seg, parent);
    if (hit) { parent = Number(hit.id); continue; }
    if (o.create === false) throw new Error(`folder not found: ${seg} (in ${parent ?? "root"})`);
    parent = Number((await createFolder(drime, seg, parent)).id);
  }
  if (parent === null) throw new Error("ensureFolder: empty path");
  return parent;
}

/** Move entries to trash (never deletes forever). */
export const trash = (drime: DrimeCore, ids: (number | string)[]) =>
  drime.request("POST", "/file-entries/delete", { body: { entryIds: ids.map(String), deleteForever: false }, idempotent: true });
