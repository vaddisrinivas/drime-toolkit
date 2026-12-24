// LOCAL FILE INDEX STORE: the toolkit's one STATEFUL module. Everything else is a
// pure linear pipeline over the live API; this keeps a persistent local mirror of
// the drive so `index.find` answers instantly with NO API call, `index.sync` can
// compute a client-side delta (there is no server-side changes endpoint), and the
// JSON can be backed up to / restored from Drime. Node-only (fs); the ops that use
// it are registered cli/daemon-only, mirroring the native:fs providers in ops.ts.
import { constants, readdir } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, open, readdir as readdirAsync, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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
  tags?: string[]; // tags Drime itself reports (read-only: the public API cannot set them)
};

/** Whose drive an index mirrors. Never a token, a name or an email. */
export type IndexOwner = { base: string; userId: number; workspaceId: number };

/** The on-disk document. `lastSync` is the delta watermark; `builtAt` is the last full crawl. */
export type IndexFile = {
  version: 1;
  builtAt: string | null;
  lastSync: string | null;
  entries: IndexEntry[];
  owner?: IndexOwner; // absent in indexes written before owners were recorded
};

export type Delta = { added: IndexEntry[]; modified: IndexEntry[]; deleted: IndexEntry[] };

export const emptyIndex = (): IndexFile => ({ version: 1, builtAt: null, lastSync: null, entries: [] });

const expandHome = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

/** The path the user chose with `--index` or DRIME_INDEX, or "" for the default. */
export function chosenIndexPath(explicit?: string, env: Record<string, string | undefined> = (globalThis as any).process?.env ?? {}): string {
  return (explicit && explicit.trim()) || (env.DRIME_INDEX && env.DRIME_INDEX.trim()) || "";
}

/** Resolve the index path: explicit flag (`--index`) > DRIME_INDEX env > ~/.drime/index.json. */
export function resolveIndexPath(explicit?: string, env: Record<string, string | undefined> = (globalThis as any).process?.env ?? {}): string {
  const pick = chosenIndexPath(explicit, env);
  // sample data from a simulated run must never overwrite the real index
  return pick ? expandHome(pick) : join(homedir(), ".drime", env.DRIME_SIMULATE ? "index.simulated.json" : "index.json");
}

export const sameOwner = (a: IndexOwner, b: IndexOwner): boolean =>
  a.base === b.base && a.userId === b.userId && a.workspaceId === b.workspaceId;

/** Where an owner's index lives when the default file is someone else's. */
export function ownerIndexPath(path: string, o: IndexOwner, defaultBase: string): string {
  const base = o.base === defaultBase ? "" : `-${createHash("sha256").update(o.base).digest("hex").slice(0, 8)}`;
  return path.replace(/\.json$/, `.u${o.userId}-w${o.workspaceId}${base}.json`);
}

/** The per-owner index files next to the default one. */
export async function siblingIndexes(path: string): Promise<string[]> {
  const stem = `${basename(path, ".json")}.u`;
  const names = await readdirAsync(dirname(path)).catch(() => []);
  return names.filter((n) => n.startsWith(stem) && /^\d+-w\d+(-[0-9a-f]{8})?\.json$/.test(n.slice(stem.length))).sort();
}

/** A well-formed owner with only its three fields, else undefined. */
function toOwner(o: any): IndexOwner | undefined {
  const ok = typeof o?.base === "string" && o.base && Number.isSafeInteger(o.userId) && o.userId > 0 && Number.isSafeInteger(o.workspaceId) && o.workspaceId >= 0;
  return ok ? { base: o.base, userId: o.userId, workspaceId: o.workspaceId } : undefined;
}

export function normalize(j: any): IndexFile {
  const owner = toOwner(j?.owner);
  return {
    version: 1,
    builtAt: typeof j?.builtAt === "string" ? j.builtAt : null,
    lastSync: typeof j?.lastSync === "string" ? j.lastSync : null,
    entries: Array.isArray(j?.entries) ? (j.entries as IndexEntry[]) : [],
    ...(owner && { owner }),
  };
}

/** Load the index JSON. Only a missing file is an empty index (first run is not an
 *  error). Anything else unusable throws: treating it as empty would re-upload
 *  everything and could push an empty index over a good backup. */
export async function loadIndex(path: string): Promise<IndexFile> {
  const bad = (why: string) =>
    new Error(`index ${path} ${why}; left unchanged. \`drime index restore\` or \`drime index build\` moves it aside and writes a new one`);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e: any) {
    if (e.code === "ENOENT") return emptyIndex();
    throw bad(`cannot be read (${e.code ?? e.message})`);
  }
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    throw bad("is not valid JSON");
  }
  if (!Array.isArray(j?.entries)) throw bad("has no entries array");
  return normalize(j);
}

/** The file a write to `path` must land on: symlinks are followed, even dangling ones. */
async function linkTarget(path: string): Promise<string> {
  let p = path;
  for (let hops = 0; hops < 32; hops++) {
    let link: string;
    try {
      link = await readlink(p);
    } catch (e: any) {
      if (e.code === "EINVAL" || e.code === "ENOENT") return p; // not a link, or nothing there
      throw e;
    }
    p = resolve(await realpath(dirname(p)), link);
  }
  throw new Error(`too many symlinks at ${path}`);
}

const asideName = (target: string, why: "corrupt" | "unowned") => `${target}.${why}-${new Date().toISOString().replace(/[:.]/g, "-")}`;

/** Before an index without an owner is replaced: keep a copy at <path>.unowned-<timestamp>.
 *  A copy, so a failed save leaves the index where it was. */
export async function keepUnownedIndex(path: string): Promise<string> {
  const target = await linkTarget(path);
  const aside = asideName(target, "unowned");
  await copyFile(target, aside, constants.COPYFILE_EXCL);
  return aside;
}

/** Before an index is rebuilt or restored: move an unusable one to
 *  <path>.corrupt-<timestamp> and return that name. Only a regular file is moved. */
export async function setAsideCorruptIndex(path: string): Promise<string | undefined> {
  try {
    await loadIndex(path);
    return undefined;
  } catch (err) {
    const target = await linkTarget(path);
    if (!(await stat(target)).isFile()) throw err;
    const aside = asideName(target, "corrupt");
    await rename(target, aside);
    return aside;
  }
}

/** Write atomically (temp file, then rename), keeping an existing file's mode and any symlink. */
export async function writeJsonAtomic(path: string, doc: unknown): Promise<void> {
  const target = await linkTarget(path);
  await mkdir(dirname(target), { recursive: true });
  const mode = await stat(target).then((s) => s.mode & 0o777, () => undefined);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(doc, null, 2), { flag: "wx", mode });
    if (mode !== undefined) await chmod(tmp, mode); // the umask may have narrowed it
    await rename(tmp, target);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

export const saveIndex = (path: string, idx: IndexFile): Promise<void> => writeJsonAtomic(path, idx);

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
const nativeTags = (v: unknown): { tags?: string[] } => {
  const tags = Array.isArray(v) ? v.map((t) => t?.name).filter((n): n is string => typeof n === "string") : [];
  return tags.length ? { tags } : {};
};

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
        ...nativeTags(e.tags),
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

/** What a walk left out, by reason. */
export type Excluded = { hidden: number; secret: number; symlink: number; unreadable: number };

const HIDDEN = /(^|\/)\./;
const SECRET = /(\.(pem|p12|pfx|jks|keystore|kdbx|ppk)|(^|\/)id_(rsa|dsa|ecdsa|ed25519)[^/]*)$/i;

// ".key" is both a private key and an Apple Keynote document (a zip, so it starts "PK")
async function isSecret(rel: string, abs: string): Promise<boolean> {
  if (!/\.key$/i.test(rel)) return SECRET.test(rel);
  try {
    const f = await open(abs);
    try {
      const head = Buffer.alloc(2);
      await f.read(head, 0, 2, 0);
      return head.toString("latin1") !== "PK";
    } finally {
      await f.close();
    }
  } catch {
    return true;
  }
}

/** List the files under `root`, relative paths "/"-joined. The recursive crawl is
 *  delegated to tinyglobby; we only lstat for size + mtime. mtimeMs is floored to whole
 *  ms so the watermark round-trips exactly (we persist updated_at at ms precision, so a
 *  sub-ms mtime would otherwise always read as "newer" and re-upload). Symlinks below
 *  `root` are never followed or returned; hidden and key/credential files only with
 *  `includeHidden`. A missing or unreadable `root` throws; an unreadable folder or
 *  file below it is counted and left out while the rest is listed. */
export async function walkLocalDir(root: string, opts: { includeHidden?: boolean } = {}): Promise<{ files: LocalFile[]; excluded: Excluded }> {
  const files: LocalFile[] = [];
  const excluded: Excluded = { hidden: 0, secret: 0, symlink: 0, unreadable: 0 };
  try {
    await readdirAsync(root);
  } catch (e: any) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") throw new Error(`folder not found: ${root}`);
    throw new Error(`cannot read folder ${root} (${e.code ?? e.message})`);
  }
  // tinyglobby drops symlinks without reporting them, so count them as directories are read
  const countingReaddir = (dir: any, options: any, done: any) =>
    readdir(dir, options, (err: any, entries: any) => {
      if (err && err.code !== "ENOENT") excluded.unreadable++;
      excluded.symlink += entries?.filter((e: any) => e.isSymbolicLink()).length ?? 0;
      done(null, err ? [] : entries); // one bad subfolder must not empty the whole walk
    });
  const rels = (await glob("**/*", { cwd: root, onlyFiles: true, dot: true, followSymbolicLinks: false, fs: { readdir: countingReaddir as any } })).sort();
  for (const rel of rels) {
    const abs = join(root, rel);
    try {
      const s = await lstat(abs);
      if (!s.isFile()) continue; // never a symlink, even if the listing offers one
      if (!opts.includeHidden && HIDDEN.test(rel)) excluded.hidden++;
      else if (!opts.includeHidden && (await isSecret(rel, abs))) excluded.secret++;
      else {
        await access(abs, constants.R_OK);
        files.push({ relPath: rel, absPath: abs, size: s.size, mtimeMs: Math.floor(s.mtimeMs) });
      }
    } catch (e: any) {
      // a file that vanished after the listing is simply skipped
      if (e.code !== "ENOENT") excluded.unreadable++;
    }
  }
  return { files, excluded };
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
