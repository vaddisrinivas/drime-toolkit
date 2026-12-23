// OPS = the ~40 typed verbs (here: 4). Each op carries ordered PROVIDERS.
// Provider order IS the preference order; the kernel picks the first whose
// supports() is true for the current host.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Host } from "./types.ts";
import type { Drime, FileEntry } from "./sdk/index.ts";

export type Payload = {
  bytes?: Uint8Array;
  name?: string;
  format?: string;
  location?: string;
  entries?: unknown[];
  [k: string]: unknown;
};

export type OpCtx = {
  host: Host;
  log: (m: string) => void;
  bridge?: string; // bridge base URL if one is configured/reachable
  outDir?: string; // where native upload writes
  requireLive?: boolean; // no sample data: anything needing Drime must have a client
  vars: Record<string, any>; // step `as:` bindings
  providersUsed: Record<string, string>; // opId -> provider name (accumulated by the kernel)
  drime?: Drime; // live Drime SDK client; when present, `api` providers hit the real API
};

/** Resolve a folder path ("a/b/c" or "/") to its entry id; root -> undefined. */
async function folderId(drime: Drime, path?: string): Promise<number | undefined> {
  const p = (path ?? "/").replace(/^\/+|\/+$/g, "");
  if (!p) return undefined;
  return drime.ensureFolder(p, { create: false });
}

export const NO_TOKEN = "DRIME_API_TOKEN is not set (set it, or DRIME_SIMULATE=1 to run with sample data)";

/** A folder arg is a path ("a/b", "/2026") or a numeric id ("2026"); root -> undefined. */
export async function resolveFolder(drime: Drime, v: unknown): Promise<number | undefined> {
  if (v == null || v === "" || v === "/") return undefined;
  const s = String(v);
  if (/^\d+$/.test(s)) return Number(s) || undefined;
  return folderId(drime, s);
}

/** A numeric entry id, or an entry path resolved by listing its parent folder. Throws when not found. */
export async function resolveEntryId(drime: Drime, v: unknown): Promise<number> {
  const s = String(v ?? "");
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split("/").filter(Boolean);
  const name = parts.pop();
  if (!name) throw new Error("an entry id or path is required");
  const parentId = await folderId(drime, parts.join("/"));
  for await (const e of drime.list({ parentId })) if (e.name === name) return Number(e.id);
  throw new Error(`entry not found: ${s}`);
}

/** True for the `exclude` folder itself and its direct children, so a folder is never processed into itself. */
const excluded = (e: { id?: unknown; parent_id?: unknown }, exclude: unknown) =>
  exclude != null && exclude !== "" && (String(e.id) === String(exclude) || String(e.parent_id) === String(exclude));

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const ageDays = (iso?: string) => (iso ? Math.round((Date.now() - new Date(iso).getTime()) / 86_400_000) : null);

export type Provider = {
  name: string; // "native:ffmpeg" | "api" | "native:fs" | "pure"
  offline?: true; // does real work without a Drime client
  supports: (host: Host, ctx: OpCtx) => boolean;
  // `config` is the step's resolved `with:` block (templates already expanded).
  run: (ctx: OpCtx, payload: Payload, input: any, config?: any) => Promise<Payload>;
};

export type Op = { id: string; providers: Provider[] };

const onHosts = (...h: Host[]) => (host: Host) => h.includes(host);

export function exec(bin: string, args: string[]): Promise<void> {
  return new Promise((res, rej) => {
    const p = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", rej);
    p.on("close", (code) => (code === 0 ? res() : rej(new Error(`${bin} exit ${code}: ${err.slice(-200)}`))));
  });
}

// ---- fetch: get the input bytes ----
const extOf = (name: string) => name.split(".").pop();

async function fetchFromDrime(ctx: OpCtx, input: any): Promise<Payload> {
  const id = String(input.input);
  if (ctx.drime) {
    let name = id;
    if (/^\d+$/.test(id)) {
      // the real filename drives format and viewer detection
      const j: any = await ctx.drime.request("GET", `/file-entries/${id}/model`, { query: { workspaceId: ctx.drime.workspaceId } });
      name = j?.fileEntry?.name ?? id;
    }
    ctx.log(`fetch[api]: GET /file-entries/download/{hash} for ${id} (live)`);
    return { bytes: await ctx.drime.downloadBytes(id), name, format: extOf(name) };
  }
  if (ctx.requireLive) throw new Error(NO_TOKEN);
  ctx.log(`fetch[api]: download of ${id} (simulated)`);
  return { bytes: new Uint8Array([0, 0, 0]), name: id, format: "mp4" };
}

const fetchOp: Op = {
  id: "fetch",
  providers: [
    {
      name: "native:fs",
      offline: true,
      supports: onHosts("cli", "daemon"),
      async run(ctx, _p, input) {
        if (input.input === "sample") {
          const dir = await mkdtemp(join(tmpdir(), "drime-"));
          const src = join(dir, "sample.mp4");
          ctx.log("fetch[native:fs]: synthesizing 1s sample via ffmpeg lavfi");
          await exec("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10", "-pix_fmt", "yuv420p", src]);
          return { bytes: await readFile(src), name: "sample.mp4", format: "mp4" };
        }
        const path = String(input.input);
        let bytes: Uint8Array;
        try {
          bytes = await readFile(path);
        } catch (e: any) {
          if (e?.code !== "ENOENT" || !/^\d+$/.test(path)) throw e;
          ctx.providersUsed.fetch = "api"; // not a local file: an all-digit input is a Drive id
          return fetchFromDrime(ctx, input);
        }
        ctx.log(`fetch[native:fs]: reading ${path}`);
        // basename only: the name is sent to Drime on upload
        return { bytes, name: basename(path), format: extOf(basename(path)) };
      },
    },
    {
      name: "api",
      supports: onHosts("browser", "extension", "daemon", "cli"),
      run: (ctx, _p, input) => fetchFromDrime(ctx, input),
    },
  ],
};

// ---- ffmpeg: the transcode (local binary) ----
const ffmpegOp: Op = {
  id: "ffmpeg",
  providers: [
    {
      name: "native:ffmpeg",
      offline: true,
      supports: onHosts("cli", "daemon"),
      async run(ctx, payload, input) {
        const to = input.to ?? "gif";
        const dir = await mkdtemp(join(tmpdir(), "drime-ff-"));
        const inp = join(dir, "in." + (payload.format ?? "mp4"));
        const out = join(dir, "out." + to);
        await writeFile(inp, payload.bytes!);
        const args = ["-y", "-i", inp];
        if (to !== "gif" && to !== "mp3") args.push("-crf", String(input.crf ?? 23));
        args.push(out);
        ctx.log(`ffmpeg[native:ffmpeg]: ${payload.format} -> ${to} (crf ${input.crf ?? 23}) via real ffmpeg`);
        await exec("ffmpeg", args);
        return { ...payload, bytes: await readFile(out), name: (payload.name || "out").replace(/\.\w+$/, "") + "." + to, format: to };
      },
    },
  ],
};

// ---- upload: store the result. `api` (cloud) wins whenever a live client is
// present or on hosts without disk; `native:fs` is the offline local-save fallback. ----
const uploadOp: Op = {
  id: "upload",
  providers: [
    {
      name: "api",
      supports: (h, ctx) => !!ctx.drime || h === "browser" || h === "extension",
      async run(ctx, payload) {
        const sha256 = payload.bytes ? sha256Hex(payload.bytes) : undefined;
        if (ctx.drime && payload.bytes) {
          ctx.log(`upload[api]: POST /uploads (${payload.name}, ${payload.bytes.length} bytes) (live)`);
          const e = await ctx.drime.uploadFile(payload.bytes, payload.name ?? "out.bin", { fileHash: sha256 });
          return { ...payload, location: `drime://files/${e.id}`, entryId: e.id, hash: e.hash, sha256 };
        }
        ctx.log(`upload[api]: POST /uploads (${payload.name}) (simulated upload)`);
        return { ...payload, location: `drime://files/${payload.name}`, sha256 };
      },
    },
    {
      name: "native:fs",
      supports: onHosts("cli", "daemon"), // offline fallback: save to the local out dir
      async run(ctx, payload) {
        const dir = ctx.outDir ?? join(process.cwd(), "proof", "parity", "out");
        await mkdir(dir, { recursive: true });
        const dest = join(dir, (payload.name ?? "out.bin").split("/").pop()!);
        if (payload.bytes) await writeFile(dest, payload.bytes);
        ctx.log(`upload[native:fs]: wrote ${dest} (${payload.bytes?.length ?? 0} bytes)`);
        return { ...payload, location: dest, sha256: payload.bytes ? sha256Hex(payload.bytes) : undefined };
      },
    },
  ],
};

// ---- list: api-only verb ----
const listOp: Op = {
  id: "list",
  providers: [
    {
      name: "api",
      supports: () => true,
      async run(ctx, _p, input, cfg) {
        if (ctx.drime) {
          ctx.log(`list[api]: GET /drive/file-entries parent=${input.folder} (live)`);
          const parentId = await resolveFolder(ctx.drime, input.folder);
          const entries: FileEntry[] = [];
          for await (const e of ctx.drime.list({ parentId })) {
            if (excluded(e, cfg?.exclude)) continue;
            entries.push(e);
            if (input.limit && entries.length >= input.limit) break;
          }
          return { entries };
        }
        ctx.log(`list[api]: GET /drive/file-entries parent=${input.folder} (simulated)`);
        const all = [{ id: 1, name: "report.pdf" }, { id: 2, name: "photos" }, { id: 3, name: "invoices" }];
        return { entries: all.slice(0, input.limit) };
      },
    },
  ],
};

// ---- a slice of the ~30 domain verbs, used by the converted recipes ----
const anyHost = () => true;

const meOp: Op = {
  id: "me",
  providers: [{ name: "api", supports: anyHost, async run(ctx) {
    if (ctx.drime) {
      ctx.log("me[api]: GET /users/me (live)");
      const me: any = await ctx.drime.request("GET", "/users/me");
      return { entry: me?.user ?? me?.data ?? me };
    }
    ctx.log("me[api]: GET /users/me (simulated)");
    return { entry: { user: "demo-user", plan: "pro", storage: "2TB" } };
  } }],
};

const usageOp: Op = {
  id: "usage",
  providers: [{ name: "api", supports: anyHost, async run(ctx) {
    if (ctx.drime) {
      ctx.log("usage[api]: GET /user/space-usage (live)");
      const u: any = await ctx.drime.request("GET", "/user/space-usage", { query: { workspaceId: ctx.drime.workspaceId } });
      const gb = (bytes?: number) => (typeof bytes === "number" ? Math.round(bytes / 1e9) : null);
      return { entry: { usedGB: gb(u?.used), availableGB: gb(u?.available), used: u?.used ?? null, available: u?.available ?? null } };
    }
    ctx.log("usage[api]: GET /user/space-usage (simulated)");
    return { entry: { usedGB: 812, availableGB: 2048 } };
  } }],
};

const walkOp: Op = {
  id: "walk",
  providers: [{ name: "api", supports: anyHost, async run(ctx, _p, _input, cfg) {
    if (ctx.drime) {
      const drime = ctx.drime;
      ctx.log(`walk[api]: GET /drive/file-entries under ${cfg?.folder ?? "/"} recursively (live)`);
      const out: any[] = [];
      const seen = new Set<number>();
      // `filesOnly` recipes still descend into folders, they just never act on one
      const emit = (e: FileEntry, isEmpty: boolean) => {
        if (cfg?.filesOnly && e.type === "folder") return;
        out.push({ id: e.id, name: e.name, size: e.file_size ?? 0, isEmpty, ageDays: ageDays(e.updated_at), type: e.type, hash: e.file_hash });
      };
      const visit = async (parentId?: number) => {
        const kids: FileEntry[] = [];
        for await (const e of drime.list({ parentId })) kids.push(e);
        for (const e of kids) {
          if (cfg?.exclude != null && String(e.id) === String(cfg.exclude)) continue;
          if (e.type !== "folder") emit(e, false);
          else if (!seen.has(e.id)) {
            seen.add(e.id);
            const sub: FileEntry[] = [];
            for await (const c of drime.list({ parentId: e.id })) sub.push(c);
            emit(e, sub.length === 0);
            if (sub.length) await visit(e.id);
          }
        }
      };
      await visit(await resolveFolder(drime, cfg?.folder));
      return { entries: out };
    }
    ctx.log(`walk[api]: list ${cfg?.folder ?? "/"} recursively (simulated)`);
    const entries = [
      { id: 11, name: "old-receipt.pdf", size: 20000, isEmpty: false, ageDays: 400, type: "pdf", hash: "sha-dup-a" },
      { id: 12, name: "Empty Folder", size: 0, isEmpty: true, ageDays: 5, type: "folder" },
      { id: 13, name: "receipt-copy.pdf", size: 20000, isEmpty: false, ageDays: 2, type: "pdf", hash: "sha-dup-a" },
      { id: 14, name: "Old Stuff", size: 0, isEmpty: true, ageDays: 900, type: "folder" },
    ];
    return { entries: cfg?.filesOnly ? entries.filter((e) => e.type !== "folder") : entries };
  } }],
};

// ---- set: the pure constructor. Merges its resolved `with` into the payload.
// Used to shape previews/results and stand in for domain lookups in config. ----
const setOp: Op = {
  id: "set",
  providers: [{ name: "pure", offline: true, supports: anyHost, async run(ctx, payload, _input, cfg) {
    ctx.log(`set[pure]: {${Object.keys(cfg ?? {}).join(", ") || ""}}`);
    return { ...payload, ...(cfg ?? {}) };
  } }],
};

const trashOp: Op = {
  id: "trash",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    if (ctx.drime && cfg?.id != null) {
      ctx.log(`trash[api]: POST /file-entries/delete id=${cfg.id} (${cfg.name}) deleteForever=false (live)`);
      await ctx.drime.trash([cfg.id]); // never deletes forever — moves to trash
    } else {
      ctx.log(`trash[api]: POST /file-entries/delete id=${cfg?.id} (${cfg?.name}) -> trash (simulated)`);
    }
    const trashed = ((payload.trashed as any[]) ?? []).concat([{ id: cfg?.id, name: cfg?.name }]);
    return { ...payload, trashed };
  } }],
};

// ---- more official file-entry verbs. Each hits a published endpoint live, else
// simulates, and appends to a named accumulator so recipes can report what they did. ----
const asArray = (v: any): any[] => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : v == null ? [] : [v]);
const accum = (payload: Payload, key: string, item: any): Payload => ({ ...payload, [key]: ((payload[key] as any[]) ?? []).concat([item]) });

const mkdirOp: Op = {
  id: "mkdir",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const path = String(cfg?.path ?? "");
    if (ctx.drime) {
      ctx.log(`mkdir[api]: ensureFolder "${path}" (live)`);
      const id = await ctx.drime.ensureFolder(path, { create: true });
      return { ...payload, folderId: id, folderPath: path };
    }
    ctx.log(`mkdir[api]: POST /folders "${path}" (simulated)`);
    return { ...payload, folderId: 0, folderPath: path };
  } }],
};

const moveOp: Op = {
  id: "move",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    if (ctx.drime && cfg?.id != null) {
      const destinationId = await folderId(ctx.drime, cfg.to) ?? null;
      ctx.log(`move[api]: POST /file-entries/move id=${cfg.id} -> ${cfg.to} (live)`);
      await ctx.drime.request("POST", "/file-entries/move", { query: { workspaceId: ctx.drime.workspaceId }, body: { entryIds: [String(cfg.id)], destinationId } });
    } else ctx.log(`move[api]: POST /file-entries/move id=${cfg?.id} -> ${cfg?.to} (simulated)`);
    return accum(payload, "moved", { id: cfg?.id, name: cfg?.name, to: cfg?.to });
  } }],
};

const copyOp: Op = {
  id: "copy",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    if (ctx.drime && cfg?.id != null) {
      const destinationId = await folderId(ctx.drime, cfg.to) ?? undefined;
      ctx.log(`copy[api]: POST /file-entries/duplicate id=${cfg.id} -> ${cfg.to ?? "same"} (live)`);
      await ctx.drime.request("POST", "/file-entries/duplicate", { query: { workspaceId: ctx.drime.workspaceId }, body: { entryIds: [String(cfg.id)], destinationId } });
    } else ctx.log(`copy[api]: POST /file-entries/duplicate id=${cfg?.id} (simulated)`);
    return accum(payload, "copied", { id: cfg?.id, name: cfg?.name, to: cfg?.to });
  } }],
};

const starOp: Op = {
  id: "star",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    if (ctx.drime && cfg?.id != null) {
      ctx.log(`star[api]: POST /file-entries/star id=${cfg.id} (live)`);
      await ctx.drime.request("POST", "/file-entries/star", { body: { entryIds: [String(cfg.id)] } });
    } else ctx.log(`star[api]: POST /file-entries/star id=${cfg?.id} (simulated)`);
    return accum(payload, "starred", { id: cfg?.id, name: cfg?.name });
  } }],
};

const restoreOp: Op = {
  id: "restore",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    if (ctx.drime && cfg?.id != null) {
      ctx.log(`restore[api]: POST /file-entries/restore id=${cfg.id} (live)`);
      await ctx.drime.request("POST", "/file-entries/restore", { body: { entryIds: [String(cfg.id)] } });
    } else ctx.log(`restore[api]: POST /file-entries/restore id=${cfg?.id} (simulated)`);
    return accum(payload, "restored", { id: cfg?.id, name: cfg?.name });
  } }],
};

const searchOp: Op = {
  id: "search",
  providers: [{ name: "api", supports: anyHost, async run(ctx, _p, input, cfg) {
    const query = String(cfg?.query ?? input?.query ?? "");
    const limit = Number(cfg?.limit ?? input?.limit ?? 50);
    // the API filters names by ONE term, so "a OR b" is one request per term, merged by id
    const terms = query.split(/\s+OR\s+/);
    const found = new Map<number, any>();
    for (const term of terms) {
      if (found.size >= limit) break;
      ctx.log(`search[api]: GET /drive/file-entries query="${term}" (${ctx.drime ? "live" : "simulated"})`);
      const hits = ctx.drime
        ? ctx.drime.list({ query: term })
        : [{ id: 1, name: "report.pdf" }, { id: 2, name: "report-2023.pdf" }, { id: 3, name: "photos" }].filter((e) => e.name.includes(term));
      for await (const e of hits) {
        if (excluded(e, cfg?.exclude)) continue;
        found.set(e.id, e);
        if (found.size >= limit) break;
      }
    }
    return { entries: [...found.values()] };
  } }],
};

const unshareOp: Op = {
  id: "unshare",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    let id = cfg?.id;
    if (ctx.drime) {
      id = await resolveEntryId(ctx.drime, id);
      ctx.log(`unshare[api]: DELETE /file-entries/${id}/shareable-link (live)`);
      await ctx.drime.request("DELETE", `/file-entries/${id}/shareable-link`);
    } else ctx.log(`unshare[api]: DELETE /file-entries/${id}/shareable-link (simulated)`);
    return accum(payload, "unshared", { id, name: cfg?.name });
  } }],
};

// ---- workspace admin: SPEC-BACKED verbs over the documented /workspace* endpoints.
// Lifetime-deal accounts get no family sharing but up to 100 workspaces, so these let a
// user run those workspaces as pseudo accounts. Each hits a published endpoint live, else
// simulates. Member invite / per-user limits are intentionally absent: not in the spec. ----
const workspacesOp: Op = {
  id: "workspaces",
  providers: [{ name: "api", supports: anyHost, async run(ctx) {
    if (ctx.drime) {
      ctx.log("workspaces[api]: GET /me/workspaces (live)");
      const j: any = await ctx.drime.request("GET", "/me/workspaces");
      const entries = (j?.workspaces ?? []).map((w: any) => ({
        id: w.id, name: w.name, members: w.members_count ?? null, role: w.currentUser?.role_name ?? null,
      }));
      return { entries };
    }
    ctx.log("workspaces[api]: GET /me/workspaces (simulated)");
    const entries = [
      { id: 1873, name: "Family", members: 3, role: "Workspace Owner" },
      { id: 1874, name: "Kids", members: 1, role: "Workspace Owner" },
    ];
    return { entries };
  } }],
};

const wsCreateOp: Op = {
  id: "wscreate",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const name = String(cfg?.name ?? "");
    if (ctx.drime) {
      ctx.log(`wscreate[api]: POST /workspace {name:"${name}"} (live)`);
      const j: any = await ctx.drime.request("POST", "/workspace", { body: { name } });
      return { ...payload, entry: j?.workspace ?? j };
    }
    ctx.log(`wscreate[api]: POST /workspace {name:"${name}"} (simulated)`);
    return { ...payload, entry: { id: 9001, name, members_count: 1 } };
  } }],
};

const wsInfoOp: Op = {
  id: "wsinfo",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.id;
    if (ctx.drime) {
      ctx.log(`wsinfo[api]: GET /workspace/${id} (live)`);
      const j: any = await ctx.drime.request("GET", `/workspace/${id}`);
      return { ...payload, entry: j?.workspace ?? j };
    }
    ctx.log(`wsinfo[api]: GET /workspace/${id} (simulated)`);
    return { ...payload, entry: { id, name: "Family", members_count: 3, role: "Workspace Owner" } };
  } }],
};

const wsRenameOp: Op = {
  id: "wsrename",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.id, name = String(cfg?.name ?? "");
    if (ctx.drime) {
      ctx.log(`wsrename[api]: PUT /workspace/${id} {name:"${name}"} (live)`);
      const j: any = await ctx.drime.request("PUT", `/workspace/${id}`, { body: { name } });
      return { ...payload, entry: j?.workspace ?? j };
    }
    ctx.log(`wsrename[api]: PUT /workspace/${id} {name:"${name}"} (simulated)`);
    return { ...payload, entry: { id, name } };
  } }],
};

const wsDeleteOp: Op = {
  id: "wsdelete",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.id;
    if (ctx.drime && id != null) {
      // Laravel method spoofing: send as POST with _method=DELETE (per spec).
      ctx.log(`wsdelete[api]: POST /workspace/${id}?_method=DELETE (live)`);
      await ctx.drime.request("POST", `/workspace/${id}`, { query: { _method: "DELETE" } });
    } else ctx.log(`wsdelete[api]: POST /workspace/${id}?_method=DELETE (simulated)`);
    return accum(payload, "deleted", { id, name: cfg?.name });
  } }],
};

const wsRolesOp: Op = {
  id: "wsroles",
  providers: [{ name: "api", supports: anyHost, async run(ctx) {
    if (ctx.drime) {
      ctx.log("wsroles[api]: GET /workspace_roles (live)");
      const j: any = await ctx.drime.request("GET", "/workspace_roles");
      const entries = (j?.pagination?.data ?? []).map((r: any) => ({ id: r.id, name: r.name, type: r.type, description: r.description ?? null }));
      return { entries };
    }
    ctx.log("wsroles[api]: GET /workspace_roles (simulated)");
    const entries = [
      { id: 1, name: "Workspace Member", type: "workspace", description: null },
      { id: 2, name: "Workspace Admin", type: "workspace", description: null },
      { id: 3, name: "Workspace Owner", type: "workspace", description: null },
    ];
    return { entries };
  } }],
};

// ---- file-operation verbs over documented endpoints.
// Each hits a published /file-entries|/folders|/entry endpoint live, else simulates.
// A folder arg goes through resolveFolder (path or id). ----

// extract — unzip a ZIP archive entry into a folder (0 = root).
const extractOp: Op = {
  id: "extract",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.id;
    if (ctx.drime && id != null) {
      const parentId = (await resolveFolder(ctx.drime, cfg?.to)) ?? 0;
      ctx.log(`extract[api]: POST /file-entries/${id}/extract parentId=${parentId} (live)`);
      const j: any = await ctx.drime.request("POST", `/file-entries/${id}/extract`, { query: { workspaceId: ctx.drime.workspaceId }, body: { parentId, password: cfg?.password ?? null } });
      return { ...payload, extracted: { id, parentId, status: j?.status ?? "success", message: j?.message } };
    }
    ctx.log(`extract[api]: POST /file-entries/${id}/extract (simulated)`);
    return { ...payload, extracted: { id, parentId: cfg?.to ?? 0, status: "success", simulated: true } };
  } }],
};

// verify — recompute the stored file's SHA-256 server-side and compare to an expected hash.
const verifyOp: Op = {
  id: "verify",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.id;
    const sha256 = cfg?.sha256 ?? cfg?.hash;
    if (ctx.drime && id != null && sha256) {
      ctx.log(`verify[api]: POST /file-entries/${id}/verify-integrity (live)`);
      const j: any = await ctx.drime.request("POST", `/file-entries/${id}/verify-integrity`, { body: { sha256 } });
      const integrity = { id, verified: !!j?.verified, serverHash: j?.serverHash ?? null, reason: j?.reason ?? null };
      // a backup that does not verify must not report success
      if (cfg?.strict && !integrity.verified) throw new Error(`verify failed for entry ${id}: ${integrity.reason ?? "hash mismatch"}`);
      // `integrity` is the single last result (files.verify); `audited` accumulates across a foreach (files.audit).
      return { ...accum(payload, "audited", integrity), integrity };
    }
    if (ctx.drime && cfg?.strict) throw new Error("verify: nothing to verify (missing entry id or SHA-256)");
    ctx.log(`verify[api]: POST /file-entries/${id}/verify-integrity (simulated)`);
    const integrity = { id, verified: true, serverHash: sha256 ?? null, simulated: true };
    return { ...accum(payload, "audited", integrity), integrity };
  } }],
};

// metadata — set modification time / EXIF / Live Photo id without re-uploading content.
const metadataOp: Op = {
  id: "metadata",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.id;
    const body: Record<string, unknown> = {};
    if (cfg?.lastModified != null) body.lastModified = Number(cfg.lastModified);
    if (cfg?.exifData != null) body.exifData = cfg.exifData;
    if (cfg?.livePhotoCID != null) body.livePhotoCID = cfg.livePhotoCID;
    if (ctx.drime && id != null) {
      ctx.log(`metadata[api]: POST /file-entries/${id}/metadata keys=${Object.keys(body).join(",") || "none"} (live)`);
      const j: any = await ctx.drime.request("POST", `/file-entries/${id}/metadata`, { body });
      return { ...payload, metadata: { id, updated: !!j?.updated, status: j?.status ?? null, keys: Object.keys(body) } };
    }
    ctx.log(`metadata[api]: POST /file-entries/${id}/metadata keys=${Object.keys(body).join(",") || "none"} (simulated)`);
    return { ...payload, metadata: { id, updated: true, keys: Object.keys(body), simulated: true } };
  } }],
};

// folderpath — resolve a folder hash to its breadcrumb (array of ancestor entries).
const folderPathOp: Op = {
  id: "folderpath",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const hash = String(cfg?.hash ?? "");
    if (ctx.drime) {
      ctx.log(`folderpath[api]: GET /folders/${hash}/path (live)`);
      const j: any = await ctx.drime.request("GET", `/folders/${hash}/path`);
      const path = (j?.path ?? []).map((e: any) => ({ id: e.id, name: e.name, type: e.type, path: e.path }));
      return { ...payload, breadcrumb: path, pathString: path.map((e: any) => e.name).join("/") };
    }
    ctx.log(`folderpath[api]: GET /folders/${hash}/path (simulated)`);
    const path = [{ id: 111344, name: "folder", type: "folder", path: "111344" }];
    return { ...payload, breadcrumb: path, pathString: "folder" };
  } }],
};

// foldercount — item count for a folder (path or id).
const folderCountOp: Op = {
  id: "foldercount",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    if (ctx.drime) {
      const fid = (await resolveFolder(ctx.drime, cfg?.folder)) ?? 0;
      ctx.log(`foldercount[api]: GET /folders/${fid}/count (live)`);
      const j: any = await ctx.drime.request("GET", `/folders/${fid}/count`);
      return { ...payload, folder: cfg?.folder, count: j?.count ?? null };
    }
    ctx.log(`foldercount[api]: GET /folders/${cfg?.folder}/count (simulated)`);
    return { ...payload, folder: cfg?.folder, count: 16 };
  } }],
};

// availname — collision-free filename for a folder ("file.txt" -> "file (1).txt").
const availNameOp: Op = {
  id: "availname",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const name = String(cfg?.name ?? "");
    if (ctx.drime) {
      const parentId = (await resolveFolder(ctx.drime, cfg?.folder)) ?? null;
      ctx.log(`availname[api]: POST /entry/getAvailableName "${name}" parentId=${parentId} (live)`);
      const j: any = await ctx.drime.request("POST", "/entry/getAvailableName", { body: { name, parentId, workspaceId: ctx.drime.workspaceId } });
      return { ...payload, requested: name, available: j?.name ?? name };
    }
    ctx.log(`availname[api]: POST /entry/getAvailableName "${name}" (simulated)`);
    return { ...payload, requested: name, available: name.replace(/(\.[^.]+)?$/, " (1)$1") };
  } }],
};

const notificationsOp: Op = {
  id: "notifications",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, input, cfg) {
    const limit = Number(cfg?.limit ?? input?.limit ?? 10);
    if (ctx.drime) {
      ctx.log(`notifications[api]: GET /notifications per_page=${limit} (live)`);
      const j: any = await ctx.drime.request("GET", "/notifications", { query: { per_page: limit, page: 1 } });
      const data = j?.pagination?.data ?? j?.data ?? [];
      const entries = data.map((n: any) => ({
        id: n?.id, type: n?.type ?? null, read: n?.read_at != null,
        time: n?.created_at ?? null, data: n?.data ?? null,
      }));
      return { ...payload, entries, total: j?.pagination?.total ?? entries.length };
    }
    ctx.log(`notifications[api]: GET /notifications per_page=${limit} (simulated)`);
    const entries = [
      { id: "a1", type: "FileShared", read: false, time: "2026-12-10T08:00:00Z", data: { message: "Alice shared report.pdf" } },
      { id: "a2", type: "StorageWarning", read: true, time: "2026-12-09T12:00:00Z", data: { message: "You are at 80% of your storage" } },
    ].slice(0, limit);
    return { ...payload, entries, total: entries.length };
  } }],
};

// ---- Send & Track: the documented /track/* endpoints. Share links can record who
// viewed/downloaded a file; these ops toggle that, list tracked files with aggregate
// counts, and pull the per-view event log for one file. Live hits the real API, else
// simulates with the exact response shapes from docs.drime.cloud/api-reference/tracking. ----
const trackSetOp: Op = {
  id: "trackset",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.id;
    const tracked = cfg?.tracked === true || String(cfg?.tracked) === "true";
    if (ctx.drime && id != null) {
      ctx.log(`trackset[api]: POST /track/setTracked {file_id:${id}, tracked:${tracked}} (live)`);
      await ctx.drime.request("POST", "/track/setTracked", { body: { file_id: Number(id), tracked } });
    } else ctx.log(`trackset[api]: POST /track/setTracked {file_id:${id}, tracked:${tracked}} (simulated)`);
    return accum(payload, "tracked", { id: id != null ? Number(id) : id, tracked });
  } }],
};

const trackListOp: Op = {
  id: "trackls",
  providers: [{ name: "api", supports: anyHost, async run(ctx) {
    if (ctx.drime) {
      ctx.log("trackls[api]: GET /track/all (live)");
      const entries: any[] = [];
      for await (const f of ctx.drime.paginate<any>("/track/all")) {
        entries.push({ id: f.id, name: f.name, type: f.type ?? null, sizeBytes: f.file_size ?? null, views: f.views_number ?? 0, downloads: f.dl_number ?? 0 });
      }
      return { entries };
    }
    ctx.log("trackls[api]: GET /track/all (simulated)");
    return { entries: [
      { id: 487159699, name: "proposal.pdf", type: "pdf", sizeBytes: 2048576, views: 15, downloads: 3 },
      { id: 487159700, name: "contract.pdf", type: "pdf", sizeBytes: 51200, views: 4, downloads: 1 },
    ] };
  } }],
};

// Shape the /track/infos event log into aggregate counts + a compact event list, and
// append one table row to the `files` accumulator so report.engagement assembles a table.
const shapeStats = (id: any, name: any, views: any[]) => ({
  id: id != null ? Number(id) : id,
  name: name ?? null,
  views: views.filter((v) => v?.action === "view").length,
  downloads: views.filter((v) => v?.action === "download").length,
  events: views.map((v) => ({ action: v?.action, date: v?.date ?? null, ip: v?.ip ?? null, location: v?.location ?? null, email: v?.email ?? null })),
});

const trackStatsOp: Op = {
  id: "trackstats",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.id, name = cfg?.name;
    let views: any[];
    if (ctx.drime) {
      ctx.log(`trackstats[api]: GET /track/infos/${id} (live)`);
      const j: any = await ctx.drime.request("GET", `/track/infos/${id}`, { query: { workspaceId: ctx.drime.workspaceId } });
      views = Array.isArray(j?.views) ? j.views : [];
    } else {
      ctx.log(`trackstats[api]: GET /track/infos/${id} (simulated)`);
      views = [
        { id: 1, file_id: Number(id), ip: "192.168.1.100", date: "2025-12-28 06:42:58", action: "view", location: "Paris, France", user_id: null, email: null },
        { id: 2, file_id: Number(id), ip: "10.0.0.4", date: "2025-12-28 07:15:10", action: "download", location: "Lyon, France", user_id: 12345, email: "viewer@example.com" },
        { id: 3, file_id: Number(id), ip: "192.168.1.100", date: "2025-12-28 09:01:22", action: "view", location: "Paris, France", user_id: null, email: null },
      ];
    }
    const row = shapeStats(id, name, views);
    // `entry` serves track.stats (one file); `files` accumulates rows for report.engagement.
    return { ...accum(payload, "files", { id: row.id, name: row.name, views: row.views, downloads: row.downloads }), entry: row };
  } }],
};

// ---- workspace FAMILY power verbs: spec-backed, but CROSS-workspace. The SDK fixes one
// workspaceId at construction; these retarget per call via drime.withWorkspace(id) so a
// single lifetime-deal account can provision, report on, clone and broadcast-share across
// its ~100 workspaces (its pseudo family accounts). Each hits documented endpoints live
// (/folders, /drive/file-entries, /user/space-usage, /workspace_files, shareable-link),
// else simulates. No invented endpoints. ----
const gbOf = (bytes?: number) => (typeof bytes === "number" ? Math.round(bytes / 1e9) : null);

// Per-workspace usage + file-count row (GET /user/space-usage + GET /workspace_files, both
// keyed by ?workspaceId). Appends to the `report` accumulator so one loop builds a table.
const wsStatsOp: Op = {
  id: "wsstats",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.workspaceId, name = cfg?.name ?? null;
    if (ctx.drime) {
      ctx.log(`wsstats[api]: GET /user/space-usage + /workspace_files workspaceId=${id} (live)`);
      const c = ctx.drime.withWorkspace(Number(id ?? 0));
      const u: any = await c.request("GET", "/user/space-usage", { query: { workspaceId: id } });
      const s: any = await c.request("GET", "/workspace_files", { query: { workspaceId: id } });
      return accum(payload, "report", { id, name, usedGB: gbOf(u?.used), availableGB: gbOf(u?.available), used: u?.used ?? null, available: u?.available ?? null, files: s?.files ?? null, size: s?.size ?? null });
    }
    ctx.log(`wsstats[api]: GET /user/space-usage + /workspace_files workspaceId=${id} (simulated)`);
    return accum(payload, "report", { id, name, usedGB: 120, availableGB: 6597, used: 120042057597, available: 6597069766656, files: 2, size: 4846974 });
  } }],
};

// ensureFolder inside a GIVEN workspace (POST /folders?workspaceId=). Appends to `created`.
const wsMkdirOp: Op = {
  id: "wsmkdir",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.workspaceId, path = String(cfg?.path ?? "");
    if (ctx.drime && path) {
      ctx.log(`wsmkdir[api]: ensureFolder "${path}" in workspace ${id} (live)`);
      const c = ctx.drime.withWorkspace(Number(id ?? 0));
      const fid = await c.ensureFolder(path, { create: true });
      return accum(payload, "created", { workspaceId: id, path, folderId: fid });
    }
    ctx.log(`wsmkdir[api]: POST /folders?workspaceId=${id} "${path}" (simulated)`);
    return accum(payload, "created", { workspaceId: id, path, folderId: 0 });
  } }],
};

// Walk a workspace's folder tree -> flat list of RELATIVE folder paths ("a", "a/b"),
// which clone-structure re-creates in each destination. Folder-only list per level.
const wsTreeOp: Op = {
  id: "wstree",
  providers: [{ name: "api", supports: anyHost, async run(ctx, _p, _input, cfg) {
    const id = cfg?.workspaceId;
    if (ctx.drime) {
      ctx.log(`wstree[api]: walk folders in workspace ${id} under ${cfg?.folder ?? "/"} (live)`);
      const c = ctx.drime.withWorkspace(Number(id ?? 0));
      const folders: string[] = [];
      const seen = new Set<number>();
      const visit = async (parentId: number | undefined, prefix: string) => {
        const kids: FileEntry[] = [];
        for await (const e of c.list({ parentId, type: "folder" })) kids.push(e);
        for (const e of kids) {
          if (e.type !== "folder" || seen.has(e.id)) continue;
          seen.add(e.id);
          const rel = prefix ? `${prefix}/${e.name}` : e.name;
          folders.push(rel);
          await visit(e.id, rel);
        }
      };
      await visit(await folderId(c, cfg?.folder), "");
      return { folders };
    }
    ctx.log(`wstree[api]: walk folders in workspace ${id} (simulated)`);
    return { folders: ["Documents", "Documents/2024", "Photos", "Shared"] };
  } }],
};

// Mint a PUBLIC shareable link for a folder resolved inside a given workspace. There is no
// documented endpoint to attach an existing entry into another workspace, so "broadcast"
// means one public link (reachable from every pseudo-account), not a per-workspace grant.
const wsShareOp: Op = {
  id: "wsshare",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const id = cfg?.workspaceId, folder = String(cfg?.folder ?? "");
    if (ctx.drime) {
      const c = ctx.drime.withWorkspace(Number(id ?? 0));
      const fid = await resolveFolder(c, folder);
      if (fid === undefined) throw new Error("broadcast-share: the drive root cannot be shared; name a folder (path or id)");
      ctx.log(`wsshare[api]: POST /file-entries/${fid}/shareable-link (workspace ${id}) (live)`);
      const link = await c.shareLink(fid, { password: cfg?.password || undefined, expiresAt: cfg?.expires || undefined, allowDownload: cfg?.allowDownload });
      return accum(payload, "shares", { workspaceId: id, folder, folderId: fid, url: link.url, hash: link.hash });
    }
    ctx.log(`wsshare[api]: POST /file-entries/<${folder}>/shareable-link (workspace ${id}) (simulated)`);
    return accum(payload, "shares", { workspaceId: id, folder, folderId: 777, url: "https://app.drime.cloud/drive/s/SIMULATED", hash: "SIMULATED" });
  } }],
};

// ---- vault: CLIENT-SIDE encrypted store. The encryption key is derived from the
// user's PASSWORD (via the vault's salt + iv; `check` verifies the derived key), so a
// plain API token CANNOT read or write vault PLAINTEXT. These verbs therefore operate
// on STRUCTURE/METADATA and CIPHERTEXT REFERENCES only — never decrypting or encrypting.
// Each hits a published /vault* endpoint live, else simulates. E2E encrypt/decrypt
// (vault.put/get) is deliberately NOT here — see docs/vault-e2e-spike.md. ----
const vaultStatusOp: Op = {
  id: "vaultStatus",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload) {
    if (ctx.drime) {
      ctx.log("vaultStatus[api]: GET /vault (live)");
      const j: any = await ctx.drime.request("GET", "/vault");
      return { ...payload, entry: j?.vault ?? null, onboarded: j?.onboarded ?? null };
    }
    ctx.log("vaultStatus[api]: GET /vault (simulated)");
    return {
      ...payload,
      entry: { id: 993, user_id: 15843, salt: "aqtS3SdP/4pgWlGsDewDMw==", check: "YYx1WHsVEwqROOwEzgnXU7fkoyCTVASPkVpVkg==", iv: "VE/FW/XvPwQ2fTB5", created_at: "2025-12-18T16:09:13.000000Z", updated_at: "2025-12-18T16:09:13.000000Z" },
      onboarded: true,
    };
  } }],
};

const vaultLsOp: Op = {
  id: "vaultLs",
  providers: [{ name: "api", supports: anyHost, async run(ctx, _p, _input, cfg) {
    const folderId = String(cfg?.folder ?? "0");
    const backup = cfg?.backup === true || cfg?.backup === "true" ? 1 : 0;
    const limit = Number(cfg?.limit ?? 200);
    const shape = (e: any) => ({ id: e.id, name: e.name, type: e.type, size: e.file_size ?? 0, encrypted: e.is_encrypted === 1 || e.is_encrypted === true, iv: e.iv ?? null, hash: e.hash ?? null });
    if (ctx.drime) {
      ctx.log(`vaultLs[api]: GET /vault/file-entries folderId=${folderId} backup=${backup} (live)`);
      const entries: any[] = [];
      for await (const e of ctx.drime.paginate<any>("/vault/file-entries", { folderId, backup })) {
        entries.push(shape(e));
        if (entries.length >= limit) break;
      }
      return { entries };
    }
    ctx.log(`vaultLs[api]: GET /vault/file-entries folderId=${folderId} (simulated)`);
    const entries = [
      { id: 111345, name: "Scan 18 Dec 2025.pdf", type: "file", file_size: 371266, is_encrypted: 1, iv: "JLo1M0ZrXoB/M5io", hash: "MTExMzQ1fHBhZA" },
      { id: 111347, name: "fisk", type: "folder", file_size: 0, is_encrypted: 1, iv: null, hash: "MTExMzQ3fHBhZA" },
    ].map(shape);
    return { entries };
  } }],
};

const vaultMoveOp: Op = {
  id: "vaultMove",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const entryIds = asArray(cfg?.ids).map((x) => Number(x));
    const destinationId = Number(cfg?.to);
    if (ctx.drime) {
      ctx.log(`vaultMove[api]: POST /vault/file-entries/move entryIds=[${entryIds.join(",")}] -> ${destinationId} (live)`);
      await ctx.drime.request("POST", "/vault/file-entries/move", { body: { destinationId, entryIds } });
    } else ctx.log(`vaultMove[api]: POST /vault/file-entries/move entryIds=[${entryIds.join(",")}] -> ${destinationId} (simulated)`);
    return accum(payload, "moved", { entryIds, to: destinationId });
  } }],
};

const vaultDeleteOp: Op = {
  id: "vaultDelete",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const entryIds = asArray(cfg?.ids).map((x) => Number(x));
    if (!(cfg?.forever === true || cfg?.forever === "true")) throw new Error("vault deletion is permanent (the vault has no trash): pass --forever to confirm");
    if (ctx.drime && entryIds.length) {
      ctx.log(`vaultDelete[api]: POST /vault/delete-entries entryIds=[${entryIds.join(",")}] deleteForever=true (live)`);
      await ctx.drime.request("POST", "/vault/delete-entries", { body: { entryIds, deleteForever: true } });
    } else ctx.log(`vaultDelete[api]: POST /vault/delete-entries entryIds=[${entryIds.join(",")}] deleteForever=true (simulated)`);
    return accum(payload, "deleted", { entryIds, deleteForever: true });
  } }],
};

export const ops: Record<string, Op> = Object.fromEntries(
  [fetchOp, ffmpegOp, uploadOp, listOp, meOp, usageOp, walkOp, setOp, trashOp,
   mkdirOp, moveOp, copyOp, starOp, restoreOp, searchOp, unshareOp,
   workspacesOp, wsCreateOp, wsInfoOp, wsRenameOp, wsDeleteOp, wsRolesOp,
   extractOp, verifyOp, metadataOp, folderPathOp, folderCountOp, availNameOp,
   notificationsOp,
   trackSetOp, trackListOp, trackStatsOp,
   wsStatsOp, wsMkdirOp, wsTreeOp, wsShareOp,
   vaultStatusOp, vaultLsOp, vaultMoveOp, vaultDeleteOp].map((o) => [o.id, o]),
);
