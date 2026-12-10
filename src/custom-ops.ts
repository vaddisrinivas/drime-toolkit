// CUSTOM OPS = the escape hatch. Logic a linear YAML pipeline can't express lives
// here as a named op with its own providers, referenced from a recipe via
// `- custom: <name>`. This is how the ~82 non-pipeline features stay as config at
// the recipe level while their irreducible logic stays as code — without growing
// the YAML grammar into a programming language.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec, type Op } from "./ops.ts";
import { buildView } from "./viewers.ts";
import {
  crawl,
  computeDelta,
  findEntries,
  indexBytes,
  loadIndex,
  resolveIndexPath,
  saveIndex,
  type IndexFile,
} from "./index-store.ts";

const onHosts =
  (...h: string[]) =>
  (host: string) =>
    h.includes(host);

// Extract the first video frame as a PNG (native ffmpeg / wasm / bridge).
const thumbnail: Op = {
  id: "thumbnail",
  providers: [
    {
      name: "native:ffmpeg",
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
    {
      name: "wasm:ffmpeg",
      supports: onHosts("browser", "extension"),
      async run(ctx, payload) {
        ctx.log("thumbnail[wasm:ffmpeg]: would extract first frame in-page -> png");
        return { ...payload, name: (payload.name || "out").replace(/\.\w+$/, "") + ".png", format: "png" };
      },
    },
    {
      name: "bridge",
      supports: (_h, ctx) => !!ctx.bridge,
      async run(ctx, payload) {
        ctx.log(`thumbnail[bridge]: POST ${ctx.bridge}/op/thumbnail (fallback)`);
        return { ...payload, format: "png" };
      },
    },
  ],
};

// Create a public share link. Pure API (official POST /file-entries/{id}/shareable-link),
// so it runs on every host. Live when a client + a numeric entry id are present,
// else simulated. The entry id comes from an upstream upload (payload.entryId),
// a step `with: { id }`, or a numeric `path`/`entryId` input.
const isIsoDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v);
const sharelink: Op = {
  id: "sharelink",
  providers: [
    {
      name: "api",
      supports: () => true,
      async run(ctx, payload, input, cfg) {
        const raw = (payload as any).entryId ?? cfg?.id ?? input?.entryId ?? input?.path;
        const entryId = typeof raw === "number" ? raw : /^\d+$/.test(String(raw ?? "")) ? Number(raw) : undefined;
        const allowDownload = cfg?.["allow-download"] ?? cfg?.allowDownload ?? input?.["allow-download"] ?? input?.policy?.download ?? true;
        const password = cfg?.password ?? input?.password ?? input?.policy?.password;
        const expiresAt = cfg?.expiresAt ?? input?.expiresAt ?? (isIsoDate(input?.expires) ? input.expires : undefined);
        const shares = ((payload as any).shares as any[]) ?? [];
        if (ctx.drime && entryId != null) {
          ctx.log(`sharelink[api]: POST /file-entries/${entryId}/shareable-link (live)`);
          const link = await ctx.drime.shareLink(entryId, { allowDownload: !!allowDownload, password, expiresAt });
          return { ...payload, location: link.url, shareUrl: link.url, shareHash: link.hash, shares: shares.concat([{ id: entryId, url: link.url }]) };
        }
        const id = Math.random().toString(36).slice(2, 8);
        const url = `drime://share/${id}`;
        ctx.log(`sharelink[api]: POST /file-entries/${raw}/shareable-link expires=${expiresAt ?? "never"} download=${allowDownload} (simulated)`);
        return { ...payload, location: url, shareUrl: url, shares: shares.concat([{ id: entryId ?? raw, url }]) };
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
const INDEX_FOLDER = ".drime-index"; // hidden Drime folder holding the backed-up index.json
const INDEX_REMOTE_NAME = "index.json";

const pathOf = (cfg: any, input: any): string => resolveIndexPath(cfg?.path ?? input?.index);
const nowIso = () => new Date().toISOString();

// index.build — full recursive crawl -> persist every entry locally.
const indexBuild: Op = {
  id: "indexBuild",
  providers: [
    {
      name: "native:fs",
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const path = pathOf(cfg, input);
        ctx.log(`index.build[native:fs]: crawling drive -> ${path}${ctx.drime ? " (live)" : " (simulated)"}`);
        const entries = await crawl(ctx.drime);
        const at = nowIso();
        const idx: IndexFile = { version: 1, builtAt: at, lastSync: at, entries };
        await saveIndex(path, idx);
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
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const path = pathOf(cfg, input);
        const query = String(cfg?.query ?? input?.query ?? "");
        const idx = await loadIndex(path);
        const entries = findEntries(idx, query);
        ctx.log(`index.find[native:fs]: "${query}" -> ${entries.length}/${idx.entries.length} (local, no API)`);
        return { ...payload, index: path, query, count: entries.length, entries };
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
        const path = pathOf(cfg, input);
        const old = await loadIndex(path);
        ctx.log(`index.sync[native:fs]: re-crawling (since ${old.lastSync ?? "never"})${ctx.drime ? " (live)" : " (simulated)"}`);
        const next = await crawl(ctx.drime);
        const delta = computeDelta(old, next, old.lastSync);
        const at = nowIso();
        const idx: IndexFile = { version: 1, builtAt: old.builtAt ?? at, lastSync: at, entries: next };
        await saveIndex(path, idx);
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
      supports: fsHosts,
      async run(ctx, payload, input, cfg) {
        const path = pathOf(cfg, input);
        const idx = await loadIndex(path);
        const driftMs = idx.lastSync ? Date.now() - Date.parse(idx.lastSync) : null;
        const driftSeconds = driftMs == null ? null : Math.max(0, Math.round(driftMs / 1000));
        const status = {
          index: path,
          exists: idx.builtAt != null || idx.entries.length > 0,
          count: idx.entries.length,
          builtAt: idx.builtAt,
          lastSync: idx.lastSync,
          driftSeconds,
        };
        ctx.log(`index.status[native:fs]: ${status.count} entries, lastSync=${idx.lastSync ?? "never"}, drift=${driftSeconds ?? "n/a"}s`);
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
        const path = pathOf(cfg, input);
        const idx = await loadIndex(path);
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
        const path = pathOf(cfg, input);
        if (ctx.drime) {
          const folderId = await ctx.drime.ensureFolder(INDEX_FOLDER, { create: false });
          let found: { id: number | string } | undefined;
          for await (const e of ctx.drime.list({ parentId: folderId })) {
            if (e.name === INDEX_REMOTE_NAME) found = e;
          }
          if (!found) throw new Error(`index.restore: ${INDEX_FOLDER}/${INDEX_REMOTE_NAME} not found on Drime`);
          ctx.log(`index.restore[native:fs]: downloadBytes(${found.id}) -> ${path} (live)`);
          const bytes = await ctx.drime.downloadBytes(found.id);
          await writeFile(path, bytes);
          const idx = await loadIndex(path);
          return { ...payload, index: path, count: idx.entries.length, restored: true, lastSync: idx.lastSync };
        }
        ctx.log(`index.restore[native:fs]: would download ${INDEX_FOLDER}/${INDEX_REMOTE_NAME} -> ${path} (simulated)`);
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
        const fileHash = createHash("sha256").update(bytes).digest("hex");
        if (ctx.drime) {
          ctx.log(`dedupe-check[native:fs]: sha256(${path})=${fileHash.slice(0, 12)}… POST /file-entries/hash/check (live)`);
          const j: any = await ctx.drime.request("POST", "/file-entries/hash/check", { body: { fileHash, workspaceId: 0 } });
          return { ...payload, path, fileHash, exists: !!j?.exists, entry: j?.entry ?? null };
        }
        ctx.log(`dedupe-check[native:fs]: sha256(${path})=${fileHash.slice(0, 12)}… (simulated, no API)`);
        return { ...payload, path, fileHash, exists: false, simulated: true };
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
          if (!e || !e.hash || e.type === "folder" || e.isEmpty) continue;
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

export const customOps: Record<string, Op> = Object.fromEntries(
  [thumbnail, sharelink, render, indexBuild, indexFind, indexSync, indexStatus, indexBackup, indexRestore,
   dedupeCheck, dedupeScan].map((o) => [o.id, o]),
);
