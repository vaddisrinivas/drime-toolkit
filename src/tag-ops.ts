// tags.* ops. Local file first; only tags.sync talks to Drive. cli/daemon only (fs).
import { isDeepStrictEqual } from "node:util";
import { chooseIndex, INDEX_FOLDER } from "./custom-ops.ts";
import { findEntries, loadIndex, resolveIndexPath, sameOwner, type IndexFile } from "./index-store.ts";
import type { Op, OpCtx } from "./ops.ts";
import { editTags, liveTags, loadTags, mergeTags, parseTags, saveTags, taggedEntries, tagsPathFor, type TagFile } from "./tag-store.ts";

const fsHosts = (host: string) => host === "cli" || host === "daemon";
const REMOTE_NAME = /^tags( \(\d+\))?\.json$/; // also the name Drime may give a second upload

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v : String(v ?? "").split(",")).map((t) => String(t).trim()).filter(Boolean);

async function open(cfg: any, input: any): Promise<{ idx: IndexFile; path: string; doc: TagFile }> {
  const indexPath = resolveIndexPath(cfg?.path ?? input?.index);
  const idx = await loadIndex(indexPath);
  if (!idx.entries.length) throw new Error(`index ${indexPath} is empty: run \`drime index build\` first`);
  const path = tagsPathFor(indexPath);
  const doc = await loadTags(path);
  if (doc.owner && idx.owner && !sameOwner(doc.owner, idx.owner)) throw new Error(`tags file ${path} belongs to another Drime account or workspace`);
  return { idx, path, doc };
}

const edit = (id: string, mode: "add" | "remove"): Op => ({
  id,
  providers: [{
    name: "native:fs",
    offline: true,
    supports: fsHosts,
    async run(ctx: OpCtx, payload, input, cfg) {
      const tags = list(cfg?.tags ?? input?.tags);
      if (!tags.length) throw new Error(`tags.${mode}: give at least one tag with --tags`);
      const query = String(cfg?.query ?? input?.query ?? "").trim();
      if (!query) throw new Error(`tags.${mode}: name a file (path, name or glob)`);
      const { idx, path, doc } = await open(cfg, input);
      // an exact path means that one file; anything else is a search
      const exact = idx.entries.filter((e) => e.path === query);
      const targets = exact.length ? exact : findEntries(idx, query);
      const out = editTags(idx, doc, targets, tags, mode, new Date().toISOString());
      if (out.changed.length) await saveTags(path, out.doc);
      for (const c of out.changed) ctx.log(`tags.${mode}: ${c.path} -> [${c.tags.join(", ")}]`);
      ctx.log(`tags.${mode}: ${out.changed.length} of ${targets.length} matches changed; \`drime tags sync\` publishes them`);
      return { ...payload, file: path, matched: targets.length, changed: out.changed };
    },
  }],
});

export const tagAdd = edit("tagAdd", "add");
export const tagRemove = edit("tagRemove", "remove");

export const tagFind: Op = {
  id: "tagFind",
  providers: [{
    name: "native:fs",
    offline: true,
    supports: fsHosts,
    async run(ctx, payload, input, cfg) {
      const tag = String(cfg?.tag ?? input?.tag ?? "").trim();
      const { idx, doc } = await open(cfg, input);
      const entries = taggedEntries(idx, doc).filter((e) => !tag || e.tags.includes(tag));
      for (const e of entries) ctx.log(`${e.path}  [${e.tags.join(", ")}]`);
      ctx.log(`tags.find: ${entries.length} tagged${tag ? ` "${tag}"` : ""} (local, no API)`);
      return { ...payload, tag, count: entries.length, entries };
    },
  }],
};

// Pull every remote copy, merge, push only if Drive lacks something, then trash the
// copies that were read. A copy another machine uploads meanwhile is left for next time.
export const tagSync: Op = {
  id: "tagSync",
  providers: [{
    name: "native:fs",
    supports: fsHosts,
    async run(ctx, payload, input, cfg) {
      const { path: indexPath, owner } = await chooseIndex(ctx, cfg, input);
      const path = tagsPathFor(indexPath);
      const local = await loadTags(path);
      if (!ctx.drime) {
        ctx.log(`tags.sync: would merge ${path} with ${INDEX_FOLDER}/tags.json (simulated)`);
        return { ...payload, file: path, pushed: false, simulated: true };
      }
      if (local.owner && !sameOwner(local.owner, owner!)) throw new Error(`tags.sync: ${path} belongs to another Drime account or workspace`);
      const folderId = await ctx.drime.ensureFolder(INDEX_FOLDER, { create: true });
      const copies: number[] = [];
      for await (const e of ctx.drime.list({ parentId: folderId })) if (REMOTE_NAME.test(e.name)) copies.push(e.id);
      let remote: TagFile = { version: 1, files: {} };
      for (const id of copies) {
        remote = mergeTags(remote, parseTags(new TextDecoder().decode(await ctx.drime.downloadBytes(id))));
      }
      const merged = mergeTags({ ...local, owner }, remote);
      await saveTags(path, merged);
      // merged holds all of remote, so it differs only when this machine has something newer
      const same = isDeepStrictEqual(merged.files, remote.files);
      const pushed = Object.keys(merged.files).length > 0 && (copies.length !== 1 || !same);
      if (pushed) {
        const bytes = new TextEncoder().encode(JSON.stringify(merged));
        await ctx.drime.uploadFile(bytes, "tags.json", { parentId: folderId, mime: "application/json" });
        if (copies.length) await ctx.drime.trash(copies);
      }
      const files = Object.values(merged.files).filter((r) => liveTags(r).length).length;
      ctx.log(`tags.sync: ${files} tagged files; ${pushed ? "pushed" : "Drive already current"}`);
      return { ...payload, file: path, files, pushed };
    },
  }],
};
