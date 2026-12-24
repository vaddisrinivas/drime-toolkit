// CUSTOM OPS = the escape hatch. Logic a linear YAML pipeline can't express lives
// here as a named op with its own providers, referenced from a recipe via
// `- custom: <name>`. This is how the ~82 non-pipeline features stay as config at
// the recipe level while their irreducible logic stays as code — without growing
// the YAML grammar into a programming language.
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec, resolveEntryId, sha256Hex, type Op, type OpCtx } from "./ops.ts";
import { createDrime } from "./sdk/index.ts";
import { buildView } from "./viewers.ts";
import { tagAdd, tagFind, tagRemove, tagSync } from "./tag-ops.ts";
import { lastOpenedMap, moveToTrash, planOffload } from "./offload.ts";
import {
  chosenIndexPath,
  crawl,
  computeDelta,
  emptyIndex,
  findEntries,
  indexBytes,
  keepUnownedIndex,
  loadIndex,
  normalize,
  ownerIndexPath,
  planFolderSync,
  resolveIndexPath,
  sameOwner,
  saveIndex,
  setAsideCorruptIndex,
  siblingIndexes,
  walkLocalDir,
  type IndexEntry,
  type IndexFile,
  type IndexOwner,
} from "./index-store.ts";

const onHosts =
  (...h: string[]) =>
  (host: string) =>
    h.includes(host);

// Extract the first video frame as a PNG (local ffmpeg).
const thumbnail: Op = {
  id: "thumbnail",
  providers: [
    {
      name: "native:ffmpeg",
      offline: true,
      supports: onHosts("cli", "daemon"),
      async run(ctx, payload) {
        const dir = await mkdtemp(join(tmpdir(), "drime-th-"));
        const inp = join(dir, "in." + (payload.format ?? "mp4"));
        const out = join(dir, "thumb.png");
        await writeFile(inp, payload.bytes!);
        ctx.log("thumbnail[native:ffmpeg]: extracting first frame -> png");
        await exec("ffmpeg", ["-y", "-i", inp, "-frames:v", "1", out]);
        return { ...payload, bytes: await readFile(out), name: (payload.name || "out").replace(/\.\w+$/, "") + ".png", format: "png" };
      },
    },
  ],
};

// Create a public share link. Pure API (official POST /file-entries/{id}/shareable-link),
// so it runs on every host. Live when a client is present, else simulated. The entry
// comes from a step `with: { id }`, an upstream upload (payload.entryId), or a
// `path`/`entryId` input (numeric id or Drive path).
const isIsoDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v));
const sharelink: Op = {
  id: "sharelink",
  providers: [
    {
      name: "api",
      supports: () => true,
      async run(ctx, payload, input, cfg) {
        const raw = cfg?.id ?? (payload as any).entryId ?? input?.entryId ?? input?.path;
        let entryId = typeof raw === "number" ? raw : /^\d+$/.test(String(raw ?? "")) ? Number(raw) : undefined;
        const allowDownload = cfg?.["allow-download"] ?? cfg?.allowDownload ?? input?.["allow-download"] ?? input?.allowDownload ?? true;
        const password = cfg?.password ?? input?.password;
        const expiresAt = cfg?.expiresAt ?? input?.expiresAt ?? (input?.expires || undefined);
        // silently dropping a bad date would create a link that never expires
        if (expiresAt && !isIsoDate(expiresAt)) throw new Error(`expires must be an ISO date (e.g. 2026-12-31), got "${expiresAt}"`);
        const shares = ((payload as any).shares as any[]) ?? [];
        if (ctx.drime) {
          entryId ??= await resolveEntryId(ctx.drime, raw);
          ctx.log(`sharelink[api]: POST /file-entries/${entryId}/shareable-link (live)`);
          const link = await ctx.drime.shareLink(entryId, { allowDownload: !!allowDownload, password, expiresAt });
          return { ...payload, location: link.url, shareUrl: link.url, shareHash: link.hash, trackId: entryId, shares: shares.concat([{ id: entryId, url: link.url }]) };
        }
        const id = Math.random().toString(36).slice(2, 8);
        const url = `drime://share/${id}`;
        ctx.log(`sharelink[api]: POST /file-entries/${raw}/shareable-link expires=${expiresAt ?? "never"} download=${allowDownload} (simulated)`);
        return { ...payload, location: url, shareUrl: url, trackId: entryId, shares: shares.concat([{ id: entryId ?? raw, url }]) };
      },
    },
  ],
};

// Render fetched bytes into a typed view model (email/table/image/markdown/code).
// Pure, so it resolves on every host; the UI/extension surfaces paint `payload.view`.
const render: Op = {
  id: "render",
  providers: [
    {
      name: "pure",
      offline: true,
      supports: () => true,
      async run(ctx, payload, input, cfg) {
        const kind = cfg?.kind ?? input?.kind ?? "auto";
        const bytes = (payload.bytes as Uint8Array) ?? new Uint8Array();
        const name = payload.name ?? String(input?.input ?? "file");
        const view = await buildView(bytes, name, String(payload.format ?? ""), kind);
        ctx.log(`render[pure]: ${view.kind} view for ${name} (${bytes.length} bytes)`);
        return { ...payload, view };
      },
    },
  ],
};

// ---- LOCAL FILE INDEX ops (the one stateful capability) --------------------
// All of these touch the local fs (the persistent index JSON) and so are
// cli/daemon-only, mirroring the native:fs providers in ops.ts. On browser/
// extension hosts they legitimately have no provider — the kernel reports that
// rather than pretending. The crawl/backup/restore hit ONLY the official API
// (list/paginate/uploadFile/downloadBytes/ensureFolder); deltas are computed
// client-side because there is no server-side changes endpoint.
const fsHosts = onHosts("cli", "daemon");
export const INDEX_FOLDER = ".drime-index"; // hidden Drime folder holding the backed-up index.json
const INDEX_REMOTE_NAME = "index.json";

const pathOf = (cfg: any, input: any): string => resolveIndexPath(cfg?.path ?? input?.index);
const nowIso = () => new Date().toISOString();

const DEFAULT_BASE = createDrime().base;
const owners = new WeakMap<OpCtx, Promise<IndexOwner>>(); // one GET /users/me per run

function currentOwner(ctx: OpCtx): Promise<IndexOwner> {
  const drime = ctx.drime!;
  let owner = owners.get(ctx);
  if (!owner) {
    owner = drime.request("GET", "/users/me").then((me: any) => {
      const userId = Number((me?.user ?? me?.data ?? me)?.id);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new Error("cannot tell which Drime account this token belongs to (GET /users/me returned no user id); the local index was not used");
      }
      return { base: drime.base, userId, workspaceId: drime.workspaceId };
    });
    owners.set(ctx, owner);
  }
  return owner;
}

/** The index file this run uses. A live run never gets another owner's file: the default
 *  path falls back to a per-owner sibling, a chosen path is an error. `recovers` (build,
 *  restore) lets an unusable file through so it can be moved aside. */
export async function chooseIndex(ctx: OpCtx, cfg: any, input: any, recovers = false): Promise<{ path: string; idx: IndexFile; owner?: IndexOwner }> {
  const path = pathOf(cfg, input);
  const read = (p: string) => (recovers ? loadIndex(p).catch(emptyIndex) : loadIndex(p));
  const idx = await read(path);
  if (!ctx.drime) return { path, idx };
  const owner = await currentOwner(ctx);
  if (!idx.owner || sameOwner(idx.owner, owner)) return { path, idx, owner };
  const foreign = (p: string) => new Error(`index ${p} belongs to another Drime account, workspace or API base; left unchanged. Pass a different --index (or DRIME_INDEX)`);
  if (chosenIndexPath(cfg?.path ?? input?.index)) throw foreign(path);
  const sibling = ownerIndexPath(path, owner, DEFAULT_BASE);
  const own = await read(sibling);
  if (own.owner && !sameOwner(own.owner, owner)) throw foreign(sibling);
  ctx.log(`index: ${path} belongs to another account, workspace or API base; using ${sibling}`);
  return { path: sibling, idx: own, owner };
}

/** A simulated run has no account, so it must not write over an index that has one. */
function refuseOwned(path: string, idx: IndexFile): void {
  if (idx.owner) throw new Error(`index ${path} mirrors a real Drime account; a simulated run will not write over it. Pass a different --index`);
}

/** The index to plan against. A live run trusts only a file that records this owner: missing
 *  or unowned, it reads Drive first (`crawled`). `unowned` tells saveOwned to keep the old file. */
async function openIndex(ctx: OpCtx, cfg: any, input: any, writes: boolean): Promise<{ path: string; idx: IndexFile; crawled: boolean; unowned: boolean }> {
  const { path, idx, owner } = await chooseIndex(ctx, cfg, input);
  if (!owner) {
    if (writes) refuseOwned(path, idx);
    return { path, idx, crawled: false, unowned: false };
  }
  if (idx.owner) return { path, idx, crawled: false, unowned: false }; // chooseIndex saw it match
  ctx.log(`index: no index for this account at ${path}; reading Drive first`);
  const at = nowIso();
  return { path, idx: { version: 1, builtAt: at, lastSync: at, entries: await crawl(ctx.drime), owner }, crawled: true, unowned: isUnowned(idx, owner) };
}

async function saveOwned(ctx: OpCtx, path: string, idx: IndexFile, unowned: boolean): Promise<void> {
  if (unowned) ctx.log(`index: the old index was kept at ${await keepUnownedIndex(path)}`);
  await saveIndex(path, idx);
}

const isUnowned = (old: IndexFile, owner?: IndexOwner): boolean => !!owner && !old.owner && old.entries.length > 0;

/** Offline ops cannot know the current account: say that other indexes exist. */
async function noteSiblings(ctx: OpCtx, cfg: any, input: any, path: string): Promise<void> {
  if (chosenIndexPath(cfg?.path ?? input?.index)) return;
  const others = await siblingIndexes(path);
  if (others.length) ctx.log(`index: other accounts or workspaces have their own index next to ${path} (${others.join(", ")}); --index selects one`);
}

// index.build — full recursive crawl -> persist every entry locally.
const indexBuild: Op = {
  id: "indexBuild",
  providers: [
    {
      name: "native:fs",
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const { path, idx: old, owner } = await chooseIndex(ctx, cfg, input, true);
        if (!ctx.drime) refuseOwned(path, old);
        ctx.log(`index.build[native:fs]: crawling drive -> ${path}${ctx.drime ? " (live)" : " (simulated)"}`);
        const entries = await crawl(ctx.drime);
        const at = nowIso();
        const idx: IndexFile = { version: 1, builtAt: at, lastSync: at, entries, owner };
        const aside = await setAsideCorruptIndex(path);
        if (aside) ctx.log(`index.build[native:fs]: the old index was unusable, moved to ${aside}`);
        await saveOwned(ctx, path, idx, isUnowned(old, owner));
        ctx.log(`index.build[native:fs]: indexed ${entries.length} entries`);
        return { ...payload, index: path, count: entries.length, builtAt: at, entries };
      },
    },
  ],
};

// index.find — INSTANT local lookup (name/path substring or simple glob). NO API call.
const indexFind: Op = {
  id: "indexFind",
  providers: [
    {
      name: "native:fs",
      offline: true,
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const path = pathOf(cfg, input);
        const query = String(cfg?.query ?? input?.query ?? "");
        const idx = await loadIndex(path);
        const entries = findEntries(idx, query);
        await noteSiblings(ctx, cfg, input, path);
        ctx.log(`index.find[native:fs]: "${query}" -> ${entries.length}/${idx.entries.length} (local, no API)`);
        return { ...payload, index: path, owner: idx.owner, query, count: entries.length, entries };
      },
    },
  ],
};

// index.sync — incremental: re-crawl, diff against lastSync, rewrite, record a new watermark.
const indexSync: Op = {
  id: "indexSync",
  providers: [
    {
      name: "native:fs",
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const { path, idx: found, owner } = await chooseIndex(ctx, cfg, input);
        if (!ctx.drime) refuseOwned(path, found);
        const unowned = isUnowned(found, owner);
        if (unowned) ctx.log(`index.sync[native:fs]: ${path} does not say whose it is; no delta against it, every entry counts as added`);
        const old = unowned ? emptyIndex() : found;
        ctx.log(`index.sync[native:fs]: re-crawling (since ${old.lastSync ?? "never"})${ctx.drime ? " (live)" : " (simulated)"}`);
        const next = await crawl(ctx.drime);
        const delta = computeDelta(old, next, old.lastSync);
        const at = nowIso();
        const idx: IndexFile = { version: 1, builtAt: old.builtAt ?? at, lastSync: at, entries: next, owner };
        await saveOwned(ctx, path, idx, unowned);
        const counts = { added: delta.added.length, modified: delta.modified.length, deleted: delta.deleted.length };
        ctx.log(`index.sync[native:fs]: +${counts.added} ~${counts.modified} -${counts.deleted}, ${next.length} entries, lastSync=${at}`);
        return { ...payload, index: path, count: next.length, lastSync: at, delta, counts, entries: next };
      },
    },
  ],
};

// index.status — instant local read: entry count, lastSync time, current drift.
const indexStatus: Op = {
  id: "indexStatus",
  providers: [
    {
      name: "native:fs",
      offline: true,
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const path = pathOf(cfg, input);
        const idx = await loadIndex(path);
        const driftMs = idx.lastSync ? Date.now() - Date.parse(idx.lastSync) : null;
        const driftSeconds = driftMs == null ? null : Math.max(0, Math.round(driftMs / 1000));
        const status = {
          index: path,
          owner: idx.owner,
          exists: idx.builtAt != null || idx.entries.length > 0,
          count: idx.entries.length,
          builtAt: idx.builtAt,
          lastSync: idx.lastSync,
          driftSeconds,
        };
        ctx.log(`index.status[native:fs]: ${status.count} entries, lastSync=${idx.lastSync ?? "never"}, drift=${driftSeconds ?? "n/a"}s`);
        await noteSiblings(ctx, cfg, input, path);
        return { ...payload, ...status, status };
      },
    },
  ],
};

// index.backup — upload the local index JSON to the hidden .drime-index/ folder.
const indexBackup: Op = {
  id: "indexBackup",
  providers: [
    {
      name: "native:fs",
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const { path, idx, crawled, unowned } = await openIndex(ctx, cfg, input, false);
        if (crawled) await saveOwned(ctx, path, idx, unowned);
        const bytes = indexBytes(idx);
        if (ctx.drime) {
          const folderId = await ctx.drime.ensureFolder(INDEX_FOLDER, { create: true });
          ctx.log(`index.backup[native:fs]: uploadFile(${INDEX_REMOTE_NAME}, ${bytes.length} bytes) -> ${INDEX_FOLDER}/ (live)`);
          const e = await ctx.drime.uploadFile(bytes, INDEX_REMOTE_NAME, { parentId: folderId, mime: "application/json" });
          return { ...payload, backup: { entryId: e.id, folder: INDEX_FOLDER, bytes: bytes.length, simulated: false } };
        }
        ctx.log(`index.backup[native:fs]: would upload ${INDEX_REMOTE_NAME} (${bytes.length} bytes) -> ${INDEX_FOLDER}/ (simulated)`);
        return { ...payload, backup: { folder: INDEX_FOLDER, bytes: bytes.length, simulated: true } };
      },
    },
  ],
};

// index.restore — download .drime-index/index.json back to the local index path.
const indexRestore: Op = {
  id: "indexRestore",
  providers: [
    {
      name: "native:fs",
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        if (ctx.drime) {
          const { path, owner } = await chooseIndex(ctx, cfg, input, true);
          const folderId = await ctx.drime.ensureFolder(INDEX_FOLDER, { create: false });
          // every backup has the same name: take the newest, whatever order the listing uses
          let found: { id: number; updated_at?: string } | undefined;
          const at = (e: { updated_at?: string }) => Date.parse(e.updated_at ?? "") || 0;
          for await (const e of ctx.drime.list({ parentId: folderId })) {
            if (e.name !== INDEX_REMOTE_NAME) continue;
            if (!found || at(e) > at(found) || (at(e) === at(found) && Number(e.id) > Number(found.id))) found = e;
          }
          if (!found) throw new Error(`index.restore: ${INDEX_FOLDER}/${INDEX_REMOTE_NAME} not found on Drime`);
          ctx.log(`index.restore[native:fs]: downloadBytes(${found.id}) -> ${path} (live)`);
          const bytes = await ctx.drime.downloadBytes(found.id);
          // parse before writing: a junk download must not replace a good index
          let raw: any;
          try { raw = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* reported below */ }
          if (!Array.isArray(raw?.entries)) throw new Error("index.restore: the backup is not a drime index; local index left unchanged");
          const idx = normalize(raw);
          if (idx.owner && !sameOwner(idx.owner, owner!)) throw new Error("index.restore: the backup belongs to another Drime account, workspace or API base; local index left unchanged");
          const aside = await setAsideCorruptIndex(path);
          if (aside) ctx.log(`index.restore[native:fs]: the local index was unusable, moved to ${aside}`);
          await saveIndex(path, idx);
          return { ...payload, index: path, count: idx.entries.length, restored: true, lastSync: idx.lastSync };
        }
        ctx.log(`index.restore[native:fs]: would download ${INDEX_FOLDER}/${INDEX_REMOTE_NAME} -> ${pathOf(cfg, input)} (simulated)`);
        const path = pathOf(cfg, input);
        const idx = await loadIndex(path);
        return { ...payload, index: path, count: idx.entries.length, restored: false, simulated: true };
      },
    },
  ],
};

// ---- file dedupe ----------------------------------------------------------
// dedupeCheck: hash a LOCAL file with node crypto (cli/daemon only, like native:fs
// above) and ask the server whether that content hash already exists. Read-only.
const dedupeCheck: Op = {
  id: "dedupeCheck",
  providers: [
    {
      name: "native:fs",
      supports: onHosts("cli", "daemon"),
      async run(ctx, payload, input, cfg) {
        const path = String(cfg?.path ?? input?.path ?? input?.input ?? "");
        const bytes = await readFile(path);
        const fileHash = sha256Hex(bytes);
        if (ctx.drime) {
          ctx.log(`dedupe-check[native:fs]: sha256(${path})=${fileHash.slice(0, 12)}… POST /file-entries/hash/check (live)`);
          const j: any = await ctx.drime.request("POST", "/file-entries/hash/check", { body: { fileHash, workspaceId: ctx.drime.workspaceId } });
          return { ...payload, path, fileHash, exists: !!j?.exists, entry: j?.entry ?? null };
        }
        ctx.log(`dedupe-check[native:fs]: sha256(${path})=${fileHash.slice(0, 12)}… (simulated, no API)`);
        return { ...payload, path, fileHash, exists: false, simulated: true };
      },
    },
  ],
};

// sync.folder — one-way local -> Drive sync over the stateful local index.
// Walks a local directory, diffs each file against the index (size + mtime vs the
// entry's updated_at), uploads new/changed files (ensureFolder + uploadFile) and
// refreshes those index entries so the next run skips them. `--dry-run` reports the
// plan and persists nothing. Local fs, so cli/daemon-only, mirroring the index.* ops.
const syncFolder: Op = {
  id: "syncFolder",
  providers: [
    {
      name: "native:fs",
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const localDir = String(cfg?.local ?? input?.local ?? input?.localDir ?? "").trim();
        const remoteFolder = String(cfg?.remote ?? input?.remote ?? input?.remoteFolder ?? "").replace(/^\/+|\/+$/g, "");
        const dryRun = !!(cfg?.["dry-run"] ?? cfg?.dryRun ?? input?.["dry-run"] ?? input?.dryRun);
        const includeHidden = !!(cfg?.["include-hidden"] ?? cfg?.includeHidden ?? input?.["include-hidden"] ?? input?.includeHidden);
        if (!localDir) throw new Error("sync.folder: a local directory is required");

        const { files: local, excluded } = await walkLocalDir(localDir, { includeHidden });
        const { path, idx, unowned } = await openIndex(ctx, cfg, input, !dryRun);
        const plan = planFolderSync(local, idx, remoteFolder);
        ctx.log(`sync.folder[native:fs]: ${local.length} local files vs index ${path}${ctx.drime ? " (live)" : " (simulated)"}${dryRun ? " [dry-run]" : ""}`);
        if (excluded.unreadable) ctx.log(`sync.folder[native:fs]: skipped ${excluded.unreadable} unreadable file(s)/folder(s) under ${localDir}`);
        if (excluded.hidden || excluded.secret || excluded.symlink) {
          ctx.log(`sync.folder[native:fs]: excluded ${excluded.hidden} hidden, ${excluded.secret} key/credential, ${excluded.symlink} symlink (--include-hidden uploads hidden and key files, never symlinks)`);
        }

        const byPath = new Map(idx.entries.map((e) => [e.path, e] as const));
        const added: string[] = [];
        const updated: string[] = [];
        const skipped: string[] = [];
        try {
          for (const item of plan) {
            if (item.action === "skipped") { skipped.push(item.remotePath); continue; }
            (item.action === "added" ? added : updated).push(item.remotePath);
            if (dryRun) continue;
            const bytes = await readFile(item.absPath);
            const slash = item.remotePath.lastIndexOf("/");
            const dir = slash >= 0 ? item.remotePath.slice(0, slash) : "";
            const name = slash >= 0 ? item.remotePath.slice(slash + 1) : item.remotePath;
            let id: number | string = item.entry?.id ?? `local:${item.remotePath}`;
            if (ctx.drime) {
              const parentId = dir ? await ctx.drime.ensureFolder(dir, { create: true }) : undefined;
              ctx.log(`sync.folder[native:fs]: uploadFile(${name}, ${bytes.length} bytes) -> ${dir || "/"} (live)`);
              const e = await ctx.drime.uploadFile(bytes, name, { parentId, fileHash: sha256Hex(bytes) });
              id = e.id;
            } else {
              ctx.log(`sync.folder[native:fs]: would upload ${item.remotePath} (${bytes.length} bytes) (simulated)`);
            }
            const entry: IndexEntry = {
              id, name, path: item.remotePath, parent_id: null,
              size: item.size, updated_at: new Date(item.mtimeMs).toISOString(), type: name.split(".").pop() ?? "file",
            };
            byPath.set(item.remotePath, entry);
          }
        } finally {
          // record what DID upload, so a re-run after a failure does not upload it again
          if (!dryRun) await saveOwned(ctx, path, { ...idx, entries: [...byPath.values()] }, unowned);
        }
        const counts = { added: added.length, updated: updated.length, skipped: skipped.length };
        ctx.log(`sync.folder[native:fs]: +${counts.added} ~${counts.updated} =${counts.skipped}${dryRun ? " (dry-run, nothing persisted)" : ""}`);
        return { ...payload, localDir, remoteFolder, dryRun, index: path, counts, added, updated, skipped, excluded };
      },
    },
  ],
};

// offload — age/size-driven local -> Drive offload. Per file: upload, verify the stored
// SHA-256 server-side, and only then (purge rule) move the local copy to ~/.Trash.
// Anything unverified or un-trashable keeps its local copy. Dry-run unless apply=true.
const offload: Op = {
  id: "offload",
  providers: [
    {
      name: "native:fs",
      offline: true, // guards itself: dry-run by default, never trashes unverified
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const g = (k: string) => cfg?.[k] ?? input?.[k];
        const localDir = String(g("local") ?? "").trim();
        const remote = String(g("remote") ?? "Offload").replace(/^\/+|\/+$/g, "");
        const apply = String(g("apply")) === "true";
        const rules = {
          purgeDays: Number(g("purgeDays") ?? 180), keepDays: Number(g("keepDays") ?? 30),
          bigBytes: Number(g("bigBytes") ?? 100_000_000), maxBytes: Number(g("maxBytes") ?? 1_500_000_000),
        };
        if (!localDir) throw new Error("offload: a local directory is required");
        const { files: local, excluded } = await walkLocalDir(localDir);
        const plan = planOffload(local, await lastOpenedMap(local.map((f) => f.absPath)), rules);
        const live = !!ctx.drime && apply;
        ctx.log(`offload[native:fs]: ${plan.length} candidate files in ${localDir} ${apply ? "(apply)" : "[dry-run]"}`);
        if (excluded.unreadable) ctx.log(`offload[native:fs]: skipped ${excluded.unreadable} unreadable file(s)/folder(s) under ${localDir}`);
        if (excluded.hidden || excluded.secret || excluded.symlink) {
          ctx.log(`offload[native:fs]: excluded ${excluded.hidden} hidden, ${excluded.secret} key/credential, ${excluded.symlink} symlink (never uploaded or trashed)`);
        }
        const done: any[] = [], failed: any[] = [];
        const todo = plan.filter((p) => p.action !== "skip");
        const trash = join(homedir(), ".Trash");
        if (live && todo.some((t) => t.action === "purge") && !(await stat(trash).then((s) => s.isDirectory(), () => false))) {
          throw new Error(`storage.offload: no Trash folder at ${trash}, so purged files have nowhere to go; nothing was uploaded or moved (create the folder, or run without --apply)`);
        }
        const { path: idxPath, idx, unowned } = await openIndex(ctx, cfg, input, apply);
        const byPath = new Map(idx.entries.map((e) => [e.path, e] as const));
        for (const item of todo) {
          const remotePath = `${remote}/${item.relPath}`;
          const known = byPath.get(remotePath);
          const row = { path: item.absPath, remotePath, action: item.action, ageDays: item.ageDays, size: item.size, reason: item.reason };
          if (!apply) { done.push(row); continue; }
          try {
            const bytes = await readFile(item.absPath);
            const sha256 = sha256Hex(bytes);
            const unchanged = known && known.size === item.size && known.updated_at && Date.parse(known.updated_at) >= item.mtimeMs;
            let id: number | string = known?.id ?? `local:${remotePath}`;
            if (!unchanged) {
              if (!ctx.drime) throw new Error("no Drime session (simulated)");
              const slash = remotePath.lastIndexOf("/");
              const parentId = await ctx.drime.ensureFolder(remotePath.slice(0, slash), { create: true });
              id = (await ctx.drime.uploadFile(bytes, remotePath.slice(slash + 1), { parentId, fileHash: sha256 })).id;
            }
            if (live) {
              const j: any = await ctx.drime!.request("POST", `/file-entries/${id}/verify-integrity`, { body: { sha256 } });
              if (!j?.verified) throw new Error(`verify failed: ${j?.reason ?? "hash mismatch"}`);
            }
            byPath.set(remotePath, { id, name: item.relPath.split("/").pop()!, path: remotePath, parent_id: null, size: item.size, updated_at: new Date(Math.max(item.mtimeMs, Date.now())).toISOString(), type: "file" });
            let trashed = false;
            if (item.action === "purge" && live) {
              await moveToTrash(item.absPath, join(trash, `${Date.now()}-${item.absPath.split("/").pop()}`));
              trashed = true;
            }
            done.push({ ...row, id, trashed });
          } catch (e: any) { failed.push({ ...row, error: String(e?.message ?? e) }); }
        }
        if (apply) await saveOwned(ctx, idxPath, { ...idx, entries: [...byPath.values()] }, unowned);
        const counts = { candidates: plan.length, purge: todo.filter((t) => t.action === "purge").length, keep: todo.filter((t) => t.action === "keep").length, failed: failed.length };
        ctx.log(`offload[native:fs]: purge=${counts.purge} keep=${counts.keep} failed=${counts.failed}${apply ? "" : " (dry-run, nothing changed)"}`);
        return { ...payload, localDir, remote, apply, counts, files: done, failed, excluded };
      },
    },
  ],
};

// dedupeScan: pure grouping of already-walked entries by content hash. The
// hash/check endpoint only probes ONE hash, so grouping is done client-side over
// the listing's hashes. Emits duplicate groups and the `extras` (all but the first
// of each group) for a caller to trash. Pure -> resolves on every host.
const dedupeScan: Op = {
  id: "dedupeScan",
  providers: [
    {
      name: "pure",
      supports: () => true,
      async run(ctx, payload) {
        const entries = (payload.entries as any[]) ?? [];
        const byHash = new Map<string, any[]>();
        for (const e of entries) {
          if (!e || !e.hash || e.type === "folder" || e.isEmpty || e.size === 0) continue;
          const g = byHash.get(e.hash) ?? [];
          g.push(e);
          byHash.set(e.hash, g);
        }
        const duplicateGroups = [...byHash.values()].filter((g) => g.length > 1);
        const extras = duplicateGroups.flatMap((g) => g.slice(1));
        ctx.log(`dedupe-scan[pure]: ${duplicateGroups.length} duplicate group(s), ${extras.length} extra copy(ies) from ${entries.length} entries`);
        return { ...payload, duplicateGroups, extras };
      },
    },
  ],
};

// media.contact-sheet — thumbnail every image/video in a Drive folder (local ffmpeg,
// the same first-frame extraction the `thumbnail` op uses) and stitch them into ONE
// contact-sheet PNG via ffmpeg `tile` (local binary, so cli/daemon only). The sheet is returned as
// payload.bytes for the recipe's `upload` step to store.
const CS_W = 160;
const CS_H = 120;
const MEDIA_EXT = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "mp4", "mov", "mkv", "webm", "avi", "m4v", "mpg", "mpeg"]);
const isMediaEntry = (e: any): boolean => {
  const t = String(e?.type ?? "").toLowerCase();
  if (t === "image" || t === "video") return true;
  const ext = String(e?.name ?? "").split(".").pop()?.toLowerCase() ?? "";
  return MEDIA_EXT.has(ext);
};
const SIM_MEDIA = [
  { id: 101, name: "beach.jpg", type: "image" },
  { id: 102, name: "sunset.png", type: "image" },
  { id: 103, name: "clip.mp4", type: "video" },
  { id: 104, name: "notes.pdf", type: "pdf" }, // excluded: not image/video
  { id: 105, name: "portrait.jpeg", type: "image" },
];

const contactSheet: Op = {
  id: "contactSheet",
  providers: [
    {
      name: "native:ffmpeg",
      supports: onHosts("cli", "daemon"),
      async run(ctx, payload, input, cfg) {
        const folder = String(cfg?.folder ?? input?.folder ?? input?.input ?? "").trim();
        const columnsOpt = Number(cfg?.columns ?? input?.columns ?? 0) || 0;

        let entries: any[];
        if (ctx.drime) {
          ctx.log(`media.contact-sheet[native:ffmpeg]: GET /drive/file-entries under ${folder || "/"} (live)`);
          const parentId = folder ? await ctx.drime.ensureFolder(folder, { create: false }) : undefined;
          entries = [];
          for await (const e of ctx.drime.list({ parentId })) if (isMediaEntry(e)) entries.push(e);
        } else {
          ctx.log(`media.contact-sheet[native:ffmpeg]: list ${folder || "/"} (simulated)`);
          entries = SIM_MEDIA.filter(isMediaEntry);
        }

        if (!entries.length) {
          ctx.log("media.contact-sheet[native:ffmpeg]: no image/video entries found");
          return { ...payload, folder, count: 0, columns: 0, rows: 0, name: "contact-sheet.png", format: "png" };
        }

        const dir = await mkdtemp(join(tmpdir(), "drime-cs-"));
        const scalePad = `scale=${CS_W}:${CS_H}:force_original_aspect_ratio=decrease,pad=${CS_W}:${CS_H}:(ow-iw)/2:(oh-ih)/2`;
        let n = 0;
        for (const e of entries) {
          const tag = String(n).padStart(3, "0");
          const thumb = join(dir, `thumb-${tag}.png`);
          let src: string;
          if (ctx.drime) {
            src = join(dir, `raw-${tag}`);
            await writeFile(src, await ctx.drime.downloadBytes(e.id));
          } else {
            // synthesize a distinct test frame so the stitch path runs for real offline
            src = join(dir, `raw-${tag}.png`);
            await exec("ffmpeg", ["-y", "-f", "lavfi", "-i", `testsrc=duration=1:size=${CS_W}x${CS_H}:rate=1`, "-frames:v", "1", src]);
          }
          ctx.log(`media.contact-sheet[native:ffmpeg]: thumbnail ${e.name} -> png`);
          await exec("ffmpeg", ["-y", "-i", src, "-frames:v", "1", "-vf", scalePad, thumb]);
          n++;
        }

        const cols = columnsOpt > 0 ? columnsOpt : Math.ceil(Math.sqrt(n));
        const rows = Math.ceil(n / cols);
        const out = join(dir, "contact-sheet.png");
        ctx.log(`media.contact-sheet[native:ffmpeg]: tiling ${n} thumbnails into a ${cols}x${rows} sheet`);
        await exec("ffmpeg", ["-y", "-framerate", "1", "-start_number", "0", "-i", join(dir, "thumb-%03d.png"), "-frames:v", "1", "-vf", `tile=${cols}x${rows}`, out]);
        return { ...payload, folder, count: n, columns: cols, rows, bytes: await readFile(out), name: "contact-sheet.png", format: "png" };
      },
    },
  ],
};

export const customOps: Record<string, Op> = Object.fromEntries(
  [thumbnail, sharelink, render, indexBuild, indexFind, indexSync, indexStatus, indexBackup, indexRestore,
   dedupeCheck, dedupeScan, syncFolder, offload, contactSheet, tagAdd, tagRemove, tagFind, tagSync].map((o) => [o.id, o]),
);
