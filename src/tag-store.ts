// TAG SIDECAR: the public API can read tags but not set them, so the toolkit's own
// tags live in a small file beside the index (`index.json` -> `index.tags.json`).
// It is separate from the index because the index is rebuilt from Drive at will,
// while these tags exist nowhere else.
import { readFile } from "node:fs/promises";
import { sameOwner, writeJsonAtomic, type IndexEntry, type IndexFile, type IndexOwner } from "./index-store.ts";

/** One tag on one file. A removed tag is kept, marked off: that is how a removal reaches other machines. */
export type TagState = { at: string; off?: true };
export type TagRecord = { path: string; tags: Record<string, TagState> };
export type TagFile = { version: 1; owner?: IndexOwner; files: Record<string, TagRecord> };

export const emptyTags = (): TagFile => ({ version: 1, files: {} });
export const tagsPathFor = (indexPath: string): string => `${indexPath.replace(/\.json$/i, "")}.tags.json`;

export function parseTags(text: string): TagFile {
  const j = JSON.parse(text);
  if (j?.version !== 1 || !j.files || typeof j.files !== "object") throw new Error("not a drime tags file");
  return j as TagFile;
}

/** Only a missing file is empty: anything unreadable throws, so it is never written over. */
export async function loadTags(path: string): Promise<TagFile> {
  try {
    return parseTags(await readFile(path, "utf8"));
  } catch (e: any) {
    if (e.code === "ENOENT") return emptyTags();
    throw new Error(`tags file ${path} is unusable (${e.code ?? e.message}); left unchanged`);
  }
}

export const saveTags = (path: string, doc: TagFile): Promise<void> => writeJsonAtomic(path, doc);

const newer = (a: TagState, b: TagState) => (b.at > a.at || (b.at === a.at && b.off) ? b : a); // a tie goes to removal

/** Per file and per tag, the newer change wins, so tags added on two machines are both kept. */
export function mergeTags(a: TagFile, b: TagFile): TagFile {
  if (a.owner && b.owner && !sameOwner(a.owner, b.owner)) throw new Error("tags files belong to different Drime accounts or workspaces");
  const files = { ...a.files };
  for (const [id, r] of Object.entries(b.files)) {
    const tags = { ...files[id]?.tags };
    for (const [name, state] of Object.entries(r.tags)) tags[name] = tags[name] ? newer(tags[name], state) : state;
    files[id] = { path: files[id]?.path ?? r.path, tags };
  }
  const owner = a.owner ?? b.owner;
  return { version: 1, ...(owner && { owner }), files };
}

export const liveTags = (r: TagRecord): string[] => Object.keys(r.tags).filter((t) => !r.tags[t]!.off).sort();

/** The index entry a record is about: by id (survives rename and move), else by path (a re-upload). */
function resolver(idx: IndexFile): (id: string, r: TagRecord) => IndexEntry | undefined {
  const byId = new Map(idx.entries.map((e) => [String(e.id), e]));
  const byPath = new Map(idx.entries.map((e) => [e.path, e]));
  return (id, r) => byId.get(id) ?? byPath.get(r.path);
}

export type Tagged = { id: number | string; path: string; tags: string[] };

/** Every tagged entry of the index: Drime's own tags plus the sidecar's. */
export function taggedEntries(idx: IndexFile, doc: TagFile): Tagged[] {
  const found = resolver(idx);
  const tags = new Map<string, Set<string>>();
  const add = (e: IndexEntry, list: string[]) => {
    const set = tags.get(String(e.id)) ?? new Set<string>();
    for (const t of list) set.add(t);
    tags.set(String(e.id), set);
  };
  for (const e of idx.entries) if (e.tags?.length) add(e, e.tags);
  for (const [id, r] of Object.entries(doc.files)) {
    const e = found(id, r);
    const live = liveTags(r);
    if (e && live.length) add(e, live);
  }
  return idx.entries
    .filter((e) => tags.has(String(e.id)))
    .map((e) => ({ id: e.id, path: e.path, tags: [...tags.get(String(e.id))!].sort() }));
}

/** Add or remove tags on entries. Returns the new document and the entries that changed. */
export function editTags(idx: IndexFile, doc: TagFile, targets: IndexEntry[], tags: string[], mode: "add" | "remove", at: string): { doc: TagFile; changed: Tagged[] } {
  const found = resolver(idx);
  const files = { ...doc.files };
  const changed: Tagged[] = [];
  for (const e of targets) {
    const keys = Object.entries(files).filter(([id, r]) => found(id, r)?.id === e.id).map(([id]) => id);
    const before = new Set(keys.flatMap((k) => liveTags(files[k]!)));
    const wanted = tags.filter((t) => before.has(t) === (mode === "remove"));
    if (!wanted.length) continue;
    // a removal marks every record that resolves to this file; an addition goes on its own id
    for (const k of mode === "remove" ? keys : [String(e.id)]) {
      const next = { ...files[k]?.tags };
      for (const t of wanted) if (mode === "add" || next[t]) next[t] = mode === "add" ? { at } : { at, off: true };
      files[k] = { path: files[k]?.path ?? e.path, tags: next };
    }
    for (const t of wanted) mode === "add" ? before.add(t) : before.delete(t);
    changed.push({ id: e.id, path: e.path, tags: [...before].sort() });
  }
  const owner = doc.owner ?? idx.owner;
  return { doc: { version: 1, ...(owner && { owner }), files }, changed };
}
