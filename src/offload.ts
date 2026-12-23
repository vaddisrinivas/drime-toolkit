// Offload planning: decide, per local file, what to do from last-opened age and size.
// plan* is PURE (testable); lastOpenedMap shells out to Spotlight metadata.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, rename, rm, stat, unlink, utimes } from "node:fs/promises";
import { promisify } from "node:util";
import type { LocalFile } from "./index-store.ts";

const sh = promisify(execFile);
const DAY = 86_400_000;

export type OffloadAction = "purge" | "keep" | "skip";
export type OffloadRules = { purgeDays: number; keepDays: number; bigBytes: number; maxBytes: number };
export type OffloadItem = LocalFile & { lastOpenedMs: number; ageDays: number; action: OffloadAction; reason: string };

/** Skip dotfiles/dirs, build dirs, app bundles, our own stubs, iCloud placeholders. */
const SKIP = /(^|\/)(\.[^/]*|node_modules|Library|[^/]*\.app|[^/]*\.photoslibrary|[^/]*\.webloc|[^/]*\.icloud)(\/|$)/;
export const isOffloadable = (rel: string): boolean => !SKIP.test(rel);

/** Rules (first match wins): big AND unopened >= keepDays -> purge (a big file in use stays); unopened >= purgeDays -> purge; >= keepDays -> keep local copy; else skip. */
export function planOffload(files: LocalFile[], opened: Map<string, number>, rules: OffloadRules, now = Date.now()): OffloadItem[] {
  return files.filter((f) => isOffloadable(f.relPath)).map((f) => {
    // most recent of last-opened, modified: a file edited yesterday is never "unopened"
    const lastOpenedMs = Math.max(opened.get(f.absPath) ?? 0, f.mtimeMs);
    const ageDays = Math.floor((now - lastOpenedMs) / DAY);
    let action: OffloadAction = "skip";
    let reason = `opened ${ageDays}d ago`;
    if (lastOpenedMs < Date.UTC(1990, 0, 1)) reason = "no usable date (epoch mtime)";
    else if (f.size > rules.maxBytes) reason = `${f.size}B exceeds in-memory upload cap`;
    else if (f.size >= rules.bigBytes && ageDays >= rules.keepDays) { action = "purge"; reason = `big (${f.size}B >= ${rules.bigBytes}) and unopened ${ageDays}d`; }
    else if (ageDays >= rules.purgeDays) { action = "purge"; reason = `unopened ${ageDays}d >= ${rules.purgeDays}`; }
    else if (ageDays >= rules.keepDays) { action = "keep"; reason = `unopened ${ageDays}d >= ${rules.keepDays}`; }
    return { ...f, lastOpenedMs, ageDays, action, reason };
  });
}

/** kMDItemLastUsedDate per file (batched mdls); files Spotlight doesn't know simply have no entry. */
export async function lastOpenedMap(paths: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < paths.length; i += 200) {
    const batch = paths.slice(i, i + 200);
    try {
      const { stdout } = await sh("mdls", ["-name", "kMDItemLastUsedDate", "-raw", "-nullMarker", "", ...batch], { maxBuffer: 64 << 20 });
      const vals = stdout.split("\0");
      batch.forEach((p, j) => {
        const t = Date.parse((vals[j] ?? "").trim().replace(" +0000", "Z").replace(" ", "T"));
        if (!Number.isNaN(t)) out.set(p, t);
      });
    } catch { /* mdls unavailable (non-macOS): mtime is the only signal */ }
  }
  return out;
}

async function fingerprint(path: string): Promise<string> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return `${size}:${hash.digest("hex")}`;
}

/** Move `src` into the Trash. Across volumes a rename fails (EXDEV), so copy, check
 *  size and SHA-256 of the copy, and only then remove the original. */
export async function moveToTrash(src: string, dest: string, move: typeof rename = rename): Promise<void> {
  try {
    return await move(src, dest);
  } catch (e: any) {
    if (e.code !== "EXDEV") throw e;
  }
  try {
    await copyFile(src, dest, constants.COPYFILE_EXCL);
    if ((await fingerprint(src)) !== (await fingerprint(dest))) throw new Error("the copy in the Trash does not match; local file kept");
    const s = await stat(src);
    await utimes(dest, s.atime, s.mtime);
  } catch (e: any) {
    if (e.code !== "EEXIST") await rm(dest, { force: true }); // never remove a file that was already there
    throw e;
  }
  await unlink(src);
}
