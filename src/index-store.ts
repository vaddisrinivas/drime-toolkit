// LOCAL FILE INDEX STORE: the toolkit's one STATEFUL module. Everything else is a
// pure linear pipeline over the live API; this keeps a persistent local mirror of
// the drive so `index.find` answers instantly with NO API call, `index.sync` can
// compute a client-side delta (there is no server-side changes endpoint), and the
// JSON can be backed up to / restored from Drime. Node-only (fs); the ops that use
// it are registered cli/daemon-only, mirroring the native:fs providers in ops.ts.
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { glob } from "tinyglobby";
import type { Drime, FileEntry } from "./sdk/index.ts";

/** One mirrored drive entry. Shape is deliberately small and stable (it is persisted). */
export type IndexEntry = {
  id: number | string;
  name: string;
  path: string; // "/"-joined path from the crawl root, e.g. "Photos/2026/trip.jpg"
  parent_id: number | null;
  size: number; // bytes (from file_size)
  hash?: string;
  updated_at?: string; // ISO; the watermark delta is computed against this
  type: string; // "folder" | mime-ish file type
};

/** The on-disk document. `lastSync` is the delta watermark; `builtAt` is the last full crawl. */
export type IndexFile = {
  version: 1;
  builtAt: string | null;
  lastSync: string | null;
  entries: IndexEntry[];
};

export type Delta = { added: IndexEntry[]; modified: IndexEntry[]; deleted: IndexEntry[] };

export const emptyIndex = (): IndexFile => ({ version: 1, builtAt: null, lastSync: null, entries: [] });

const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

/** Resolve the index path: explicit flag (`--index`) > DRIME_INDEX env > ~/.drime/index.json. */
export function resolveIndexPath(explicit?: string, env: Record<string, string | undefined> = (globalThis as any).process?.env ?? {}): string {
  const pick = (explicit && explicit.trim()) || (env.DRIME_INDEX && env.DRIME_INDEX.trim()) || "";
  // sample data from a simulated run must never overwrite the real index
  return pick ? expandHome(pick) : join(homedir(), ".drime", env.DRIME_SIMULATE ? "index.simulated.json" : "index.json");
}

function normalize(j: any): IndexFile {
  return {
    version: 1,
    builtAt: typeof j?.builtAt === "string" ? j.builtAt : null,
    lastSync: typeof j?.lastSync === "string" ? j.lastSync : null,
    entries: Array.isArray(j?.entries) ? (j.entries as IndexEntry[]) : [],
  };
}

/** Load the index JSON; a missing/corrupt file yields an empty index (first run is not an error). */
export async function loadIndex(path: string): Promise<IndexFile> {
  try {
    return normalize(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return emptyIndex();
  }
}

export async function saveIndex(path: string, idx: IndexFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(idx, null, 2));
}

/** Serialize exactly what saveIndex writes (used by backup to upload the same bytes). */
export const indexBytes = (idx: IndexFile): Uint8Array => new TextEncoder().encode(JSON.stringify(idx, null, 2));

// ---- instant local lookup: name/path substring, or a simple *?/ glob ----
function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(body, "i");
}

export function findEntries(idx: IndexFile, query: string): IndexEntry[] {
  const q = (query ?? "").trim();
  if (!q) return idx.entries.slice();
  if (/[*?]/.test(q)) {
    const rx = globToRegExp(q);
    return idx.entries.filter((e) => rx.test(e.name ?? "") || rx.test(e.path ?? ""));
  }
  const lc = q.toLowerCase();
  return idx.entries.filter((e) => (e.name ?? "").toLowerCase().includes(lc) || (e.path ?? "").toLowerCase().includes(lc));
}

// ---- client-side delta: added / modified / deleted since the last watermark ----
function changedSince(prev: IndexEntry, cur: IndexEntry, since: string | null): boolean {
  const curT = cur.updated_at ? Date.parse(cur.updated_at) : NaN;
  const sinceT = since ? Date.parse(since) : NaN;
  if (!Number.isNaN(curT) && !Number.isNaN(sinceT) && curT > sinceT) return true; // moved past the watermark
  if ((prev.updated_at ?? "") !== (cur.updated_at ?? "")) return true; // updated_at advanced
  if ((prev.hash ?? "") !== (cur.hash ?? "")) return true;
  if ((prev.size ?? 0) !== (cur.size ?? 0)) return true;
  return false;
}

/** Compare the old index against a fresh crawl. deleted = ids present before, absent now. */
export function computeDelta(oldIdx: IndexFile, next: IndexEntry[], since: string | null): Delta {
  const prevById = new Map(oldIdx.entries.map((e) => [String(e.id), e]));
  const nextIds = new Set(next.map((e) => String(e.id)));
  const added: IndexEntry[] = [];
  const modified: IndexEntry[] = [];
  for (const e of next) {
    const prev = prevById.get(String(e.id));
    if (!prev) added.push(e);
    else if (changedSince(prev, e, since)) modified.push(e);
  }
  const deleted = oldIdx.entries.filter((e) => !nextIds.has(String(e.id)));
  return { added, modified, deleted };
}

// ---- the crawl: full recursive walk of the drive into IndexEntry records ----
// Live when a client is present (official paginated GET /drive/file-entries per
// parent, exactly like walkOp in ops.ts). Without a client it reads a small in-memory
// catalog so the recipes run (and are testable) in simulated mode; tests drive the
// delta with setSimulatedEntries().
export async function crawlDrime(drime: Drime): Promise<IndexEntry[]> {
  const out: IndexEntry[] = [];
  const seen = new Set<string>();
  const visit = async (parentId: number | undefined, prefix: string) => {
    const kids: FileEntry[] = [];
    for await (const e of drime.list({ parentId })) kids.push(e);
    for (const e of kids) {
      const path = prefix ? `${prefix}/${e.name}` : e.name;
      out.push({
        id: e.id,
        name: e.name,
        path,
        parent_id: (e.parent_id as number | null | undefined) ?? (parentId ?? null),
        size: e.file_size ?? 0,
        hash: e.hash,
        updated_at: e.updated_at,
        type: e.type,
      });
      if (e.type === "folder" && !seen.has(String(e.id))) {
        seen.add(String(e.id));
        await visit(e.id, path);
      }
    }
  };
  await visit(undefined, "");
  return out;
}

const DEFAULT_SIM: IndexEntry[] = [
  { id: 1, name: "Documents", path: "Documents", parent_id: null, size: 0, type: "folder", updated_at: "2026-01-01T00:00:00.000Z" },
  { id: 2, name: "report.pdf", path: "Documents/report.pdf", parent_id: 1, size: 20000, hash: "h2", type: "pdf", updated_at: "2026-01-02T00:00:00.000Z" },
  { id: 3, name: "invoice-2026.pdf", path: "Documents/invoice-2026.pdf", parent_id: 1, size: 8000, hash: "h3", type: "pdf", updated_at: "2026-01-03T00:00:00.000Z" },
  { id: 4, name: "Photos", path: "Photos", parent_id: null, size: 0, type: "folder", updated_at: "2026-01-01T00:00:00.000Z" },
  { id: 5, name: "trip.jpg", path: "Photos/trip.jpg", parent_id: 4, size: 450000, hash: "h5", type: "image", updated_at: "2026-01-04T00:00:00.000Z" },
];

let simEntries: IndexEntry[] = DEFAULT_SIM.map((e) => ({ ...e }));

/** Override the simulated-crawl catalog (tests use this to drive an incremental delta). */
export function setSimulatedEntries(entries: IndexEntry[]): void {
  simEntries = entries.map((e) => ({ ...e }));
}

/** Reset the simulated catalog to its default (keeps tests independent). */
export function resetSimulatedEntries(): void {
  simEntries = DEFAULT_SIM.map((e) => ({ ...e }));
}

/** The crawl the index ops call: live via the API when a client is present, else the sim catalog. */
export async function crawl(drime?: Drime): Promise<IndexEntry[]> {
  return drime ? crawlDrime(drime) : simEntries.map((e) => ({ ...e }));
}

// ---- one-way local -> Drive sync (sync.folder) -----------------------------
// A local file discovered under the sync root. mtimeMs is floored to whole ms so
// the watermark round-trips exactly (we persist updated_at at ms precision, so a
// sub-ms mtime would otherwise always read as "newer" and re-upload forever).
export type LocalFile = { relPath: string; absPath: string; size: number; mtimeMs: number };

/** List every file under `root`, relative paths "/"-joined. The recursive crawl and
 *  glob matching are delegated to tinyglobby; we only stat for size + mtime. mtimeMs is
 *  floored to whole ms so the watermark round-trips exactly (we persist updated_at at ms
 *  precision, so a sub-ms mtime would otherwise always read as "newer" and re-upload). A
 *  missing/unreadable root yields nothing (first run is not an error). */
export async function walkLocalDir(root: string): Promise<LocalFile[]> {
  let rels: string[];
  try {
    rels = (await glob("**/*", { cwd: root, onlyFiles: true, dot: true })).sort();
  } catch {
    return [];
  }
  const out: LocalFile[] = [];
  for (const rel of rels) {
    const abs = join(root, rel);
    try {
      const s = await stat(abs);
      out.push({ relPath: rel, absPath: abs, size: s.size, mtimeMs: Math.floor(s.mtimeMs) });
    } catch {
      // a file that vanished between listing and stat is simply skipped
    }
  }
  return out;
}

/** Join a destination folder and a local relative path into an index-style path (no leading slash). */
export function joinRemotePath(remoteFolder: string, relPath: string): string {
  const base = (remoteFolder ?? "").replace(/^\/+|\/+$/g, "");
  return base ? `${base}/${relPath}` : relPath;
}

export type SyncAction = "added" | "updated" | "skipped";
export type SyncPlanItem = LocalFile & { remotePath: string; action: SyncAction; entry?: IndexEntry };

/**
 * Decide, per local file, whether it must be uploaded. PURE: compares each local
 * file against the matching index entry (the mirror of what is already on Drive):
 * no entry -> added; size differs or local mtime is past the entry's updated_at ->
 * updated; otherwise skipped. The index is keyed by the index-style path.
 */
export function planFolderSync(local: LocalFile[], idx: IndexFile, remoteFolder: string): SyncPlanItem[] {
  const byPath = new Map(idx.entries.map((e) => [e.path, e]));
  return local.map((lf) => {
    const remotePath = joinRemotePath(remoteFolder, lf.relPath);
    const entry = byPath.get(remotePath);
    let action: SyncAction;
    if (!entry) action = "added";
    else {
      const entT = entry.updated_at ? Date.parse(entry.updated_at) : NaN;
      const changed = (entry.size ?? 0) !== lf.size || (!Number.isNaN(entT) && lf.mtimeMs > entT);
      action = changed ? "updated" : "skipped";
    }
    return { ...lf, remotePath, action, entry };
  });
}
