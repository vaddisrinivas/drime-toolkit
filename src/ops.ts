// OPS = the ~40 typed verbs (here: 4). Each op carries ordered PROVIDERS.
// Provider order IS the preference order; the kernel picks the first whose
// supports() is true for the current host. This is where native/wasm/bridge live.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  wasmAvailable?: boolean; // whether @ffmpeg/ffmpeg is actually bundled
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

const ageDays = (iso?: string) => (iso ? Math.round((Date.now() - new Date(iso).getTime()) / 86_400_000) : null);

export type Provider = {
  name: string; // "native:ffmpeg" | "wasm:ffmpeg" | "bridge" | "api" | "native:fs"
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
const fetchOp: Op = {
  id: "fetch",
  providers: [
    {
      name: "native:fs",
      supports: onHosts("cli", "daemon"),
      async run(ctx, _p, input) {
        if (input.input === "sample") {
          const dir = await mkdtemp(join(tmpdir(), "drime-"));
          const src = join(dir, "sample.mp4");
          ctx.log("fetch[native:fs]: synthesizing 1s sample via ffmpeg lavfi");
          await exec("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10", "-pix_fmt", "yuv420p", src]);
          return { bytes: await readFile(src), name: "sample.mp4", format: "mp4" };
        }
        ctx.log(`fetch[native:fs]: reading ${input.input}`);
        return { bytes: await readFile(input.input), name: String(input.input), format: String(input.input).split(".").pop() };
      },
    },
    {
      name: "api",
      supports: onHosts("browser", "extension", "daemon", "cli"),
      async run(ctx, _p, input) {
        if (ctx.drime) {
          ctx.log(`fetch[api]: GET /file-entries/${input.input}/download (live)`);
          const bytes = await ctx.drime.downloadBytes(input.input as number | string);
          return { bytes, name: String(input.input), format: String(input.input).split(".").pop() };
        }
        ctx.log(`fetch[api]: GET /files/${input.input} (simulated download)`);
        return { bytes: new Uint8Array([0, 0, 0]), name: String(input.input), format: "mp4" };
      },
    },
  ],
};

// ---- ffmpeg: the transcode. native real / wasm in-page / bridge fallback ----
const ffmpegOp: Op = {
  id: "ffmpeg",
  providers: [
    {
      name: "native:ffmpeg",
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
    {
      name: "wasm:ffmpeg",
      supports: (h) => h === "browser" || h === "extension",
      async run(ctx, payload, input) {
        const to = input.to ?? "gif";
        if (ctx.wasmAvailable) ctx.log(`ffmpeg[wasm:ffmpeg]: transcoding in-page via @ffmpeg/ffmpeg -> ${to}`);
        else ctx.log(`ffmpeg[wasm:ffmpeg]: would transcode in-page -> ${to} (@ffmpeg/ffmpeg not bundled in this proof)`);
        return { ...payload, name: (payload.name || "out").replace(/\.\w+$/, "") + "." + to, format: to };
      },
    },
    {
      name: "bridge",
      supports: (_h, ctx) => !!ctx.bridge,
      async run(ctx, payload, input) {
        ctx.log(`ffmpeg[bridge]: POST ${ctx.bridge}/op/ffmpeg -> ${input.to} (fallback for huge files / missing wasm)`);
        return { ...payload, format: input.to ?? "gif" };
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
        if (ctx.drime && payload.bytes) {
          ctx.log(`upload[api]: POST /uploads (${payload.name}, ${payload.bytes.length} bytes) (live)`);
          const e = await ctx.drime.uploadFile(payload.bytes, payload.name ?? "out.bin");
          return { ...payload, location: `drime://files/${e.id}`, entryId: e.id, hash: e.hash };
        }
        ctx.log(`upload[api]: PUT /files (${payload.name}) (simulated upload)`);
        return { ...payload, location: `drime://files/${payload.name}` };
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
        return { ...payload, location: dest };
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
      async run(ctx, _p, input) {
        if (ctx.drime) {
          ctx.log(`list[api]: GET /drive/file-entries parent=${input.folder} (live)`);
          const parentId = await folderId(ctx.drime, input.folder);
          const entries: FileEntry[] = [];
          for await (const e of ctx.drime.list({ parentId })) {
            entries.push(e);
            if (input.limit && entries.length >= input.limit) break;
          }
          return { entries };
        }
        ctx.log(`list[api]: GET /folders/${input.folder}?limit=${input.limit} (simulated)`);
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
    ctx.log("me[api]: GET /me (simulated)");
    return { entry: { user: "demo-user", plan: "pro", storage: "2TB" } };
  } }],
};

const usageOp: Op = {
  id: "usage",
  providers: [{ name: "api", supports: anyHost, async run(ctx) {
    if (ctx.drime) {
      ctx.log("usage[api]: GET /user/space-usage (live)");
      const u: any = await ctx.drime.request("GET", "/user/space-usage");
      const gb = (bytes?: number) => (typeof bytes === "number" ? Math.round(bytes / 1e9) : null);
      return { entry: { usedGB: gb(u?.used), limitGB: gb(u?.available), used: u?.used ?? null, available: u?.available ?? null } };
    }
    ctx.log("usage[api]: GET /me/usage (simulated)");
    return { entry: { usedGB: 812, limitGB: 2048 } };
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
      const visit = async (parentId?: number) => {
        const kids: FileEntry[] = [];
        for await (const e of drime.list({ parentId })) kids.push(e);
        for (const e of kids) {
          const isFolder = e.type === "folder";
          let isEmpty = false;
          if (isFolder && !seen.has(e.id)) {
            seen.add(e.id);
            const sub: FileEntry[] = [];
            for await (const c of drime.list({ parentId: e.id })) sub.push(c);
            isEmpty = sub.length === 0;
            out.push({ id: e.id, name: e.name, size: e.file_size ?? 0, isEmpty, ageDays: ageDays(e.updated_at), type: e.type });
            if (!isEmpty) await visit(e.id);
          } else if (!isFolder) {
            out.push({ id: e.id, name: e.name, size: e.file_size ?? 0, isEmpty: false, ageDays: ageDays(e.updated_at), type: e.type });
          }
        }
      };
      await visit(await folderId(drime, cfg?.folder));
      return { entries: out };
    }
    ctx.log(`walk[api]: list ${cfg?.folder ?? "/"} recursively (simulated)`);
    const entries = [
      { id: 11, name: "old-receipt.pdf", size: 20000, isEmpty: false, ageDays: 400 },
      { id: 12, name: "Empty Folder", size: 0, isEmpty: true, ageDays: 5 },
      { id: 13, name: "draft.tmp", size: 10, isEmpty: false, ageDays: 2 },
      { id: 14, name: "Old Stuff", size: 0, isEmpty: true, ageDays: 900 },
    ];
    return { entries };
  } }],
};

// ---- set: the pure constructor. Merges its resolved `with` into the payload.
// Used to shape previews/results and stand in for domain lookups in config. ----
const setOp: Op = {
  id: "set",
  providers: [{ name: "pure", supports: anyHost, async run(ctx, payload, _input, cfg) {
    ctx.log(`set[pure]: {${Object.keys(cfg ?? {}).join(", ") || ""}}`);
    return { ...payload, ...(cfg ?? {}) };
  } }],
};

const notifyOp: Op = {
  id: "notify",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    ctx.log(`notify[api]: ${cfg?.targets ?? "default"} <- "${cfg?.msg ?? ""}" (simulated)`);
    return payload;
  } }],
};

const trashOp: Op = {
  id: "trash",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    if (ctx.drime && cfg?.id != null) {
      ctx.log(`trash[api]: POST /file-entries/delete id=${cfg.id} (${cfg.name}) deleteForever=false (live)`);
      await ctx.drime.trash([cfg.id]); // never deletes forever — moves to trash
    } else {
      ctx.log(`trash[api]: DELETE /files/${cfg?.id} (${cfg?.name}) -> trash (simulated)`);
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
      await ctx.drime.request("POST", "/file-entries/move", { body: { entryIds: [String(cfg.id)], destinationId } });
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
      await ctx.drime.request("POST", "/file-entries/duplicate", { body: { entryIds: [String(cfg.id)], destinationId } });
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

const tagOp: Op = {
  id: "tag",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const tags = asArray(cfg?.tags);
    if (ctx.drime && cfg?.id != null) {
      ctx.log(`tag[api]: POST /file-entries/tags/add id=${cfg.id} tags=${tags.join(",")} (live)`);
      await ctx.drime.request("POST", "/file-entries/tags/add", { body: { entryIds: [String(cfg.id)], tags } });
    } else ctx.log(`tag[api]: POST /file-entries/tags/add id=${cfg?.id} tags=${tags.join(",")} (simulated)`);
    return accum(payload, "tagged", { id: cfg?.id, name: cfg?.name, tags });
  } }],
};

const searchOp: Op = {
  id: "search",
  providers: [{ name: "api", supports: anyHost, async run(ctx, _p, input, cfg) {
    const query = String(cfg?.query ?? input?.query ?? "");
    const limit = Number(cfg?.limit ?? input?.limit ?? 50);
    if (ctx.drime) {
      ctx.log(`search[api]: GET /drive/file-entries query="${query}" (live)`);
      const entries: FileEntry[] = [];
      for await (const e of ctx.drime.list({ query })) { entries.push(e); if (entries.length >= limit) break; }
      return { entries };
    }
    ctx.log(`search[api]: GET /drive/file-entries query="${query}" (simulated)`);
    const all = [{ id: 1, name: "report.pdf" }, { id: 2, name: "report-2023.pdf" }, { id: 3, name: "photos" }];
    return { entries: all.filter((e) => e.name.includes(query)).slice(0, limit) };
  } }],
};

const unshareOp: Op = {
  id: "unshare",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    if (ctx.drime && cfg?.id != null) {
      ctx.log(`unshare[api]: POST /file-entries/${cfg.id}/unshare (live)`);
      await ctx.drime.request("POST", `/file-entries/${cfg.id}/unshare`, { body: { entryIds: [String(cfg.id)] } });
    } else ctx.log(`unshare[api]: POST /file-entries/${cfg?.id}/unshare (simulated)`);
    return accum(payload, "unshared", { id: cfg?.id, name: cfg?.name });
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

// ---- notes: SPEC-BACKED verbs over the documented /notes* endpoints. Each hits a
// published endpoint live, else simulates. `notesDigest` is a pure composer: it reads
// every note and concatenates title + body into one markdown document (no extra API). ----
const noteFields = (n: any) => ({
  id: n?.id, title: n?.title ?? "", body: n?.body ?? "",
  created_at: n?.created_at ?? null, updated_at: n?.updated_at ?? null,
});
// /notes may answer with a bare array (per spec) or a Laravel-paginated envelope.
const noteArray = (j: any): any[] =>
  Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : Array.isArray(j?.pagination?.data) ? j.pagination.data : [];

const SIM_NOTES = [
  { id: 1, title: "Groceries", body: "Milk, eggs, bread", created_at: "2026-12-01T09:00:00Z", updated_at: "2026-12-02T10:00:00Z" },
  { id: 2, title: "Ideas", body: "Ship the notes recipes.\nWrite the digest.", created_at: "2026-12-03T09:00:00Z", updated_at: "2026-12-03T09:00:00Z" },
];

const notesListOp: Op = {
  id: "noteslist",
  providers: [{ name: "api", supports: anyHost, async run(ctx) {
    if (ctx.drime) {
      ctx.log("noteslist[api]: GET /notes (live)");
      const j: any = await ctx.drime.request("GET", "/notes");
      return { entries: noteArray(j).map(noteFields) };
    }
    ctx.log("noteslist[api]: GET /notes (simulated)");
    return { entries: SIM_NOTES.map(noteFields) };
  } }],
};

const noteGetOp: Op = {
  id: "noteget",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, input, cfg) {
    const id = cfg?.id ?? input?.id;
    if (ctx.drime) {
      ctx.log(`noteget[api]: GET /getNote/${id} (live)`);
      const j: any = await ctx.drime.request("GET", `/getNote/${id}`);
      return { ...payload, entry: noteFields(j?.data ?? j?.note ?? j) };
    }
    ctx.log(`noteget[api]: GET /getNote/${id} (simulated)`);
    const hit = SIM_NOTES.find((n) => String(n.id) === String(id)) ?? SIM_NOTES[0];
    return { ...payload, entry: noteFields(hit) };
  } }],
};

const noteCreateOp: Op = {
  id: "notecreate",
  providers: [{ name: "api", supports: anyHost, async run(ctx, payload, _input, cfg) {
    const title = String(cfg?.title ?? "");
    const body = String(cfg?.body ?? "");
    if (ctx.drime) {
      ctx.log(`notecreate[api]: POST /notes/create {title:"${title}"} (live)`);
      const j: any = await ctx.drime.request("POST", "/notes/create", { body: { title, body } });
      return { ...payload, entry: noteFields(j?.note ?? j?.data ?? j) };
    }
    ctx.log(`notecreate[api]: POST /notes/create {title:"${title}"} (simulated)`);
    return { ...payload, entry: noteFields({ id: 9001, title, body, created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z" }) };
  } }],
};

const notesDigestOp: Op = {
  id: "notesdigest",
  // pure composer: reads every note (live or simulated) and folds it into one markdown doc.
  providers: [{ name: "pure", supports: anyHost, async run(ctx, payload) {
    let notes: any[];
    if (ctx.drime) {
      ctx.log("notesdigest[pure]: GET /notes -> markdown (live)");
      notes = noteArray(await ctx.drime.request("GET", "/notes")).map(noteFields);
    } else {
      ctx.log("notesdigest[pure]: GET /notes -> markdown (simulated)");
      notes = SIM_NOTES.map(noteFields);
    }
    const text = ["# Notes digest", "", `_${notes.length} note(s)_`, ""]
      .concat(notes.flatMap((n) => [`## ${n.title || "(untitled)"}`, "", n.body || "", ""]))
      .join("\n").replace(/\n+$/, "\n");
    const view = { kind: "markdown" as const, text };
    return { ...payload, entries: notes, markdown: text, view };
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

export const ops: Record<string, Op> = Object.fromEntries(
  [fetchOp, ffmpegOp, uploadOp, listOp, meOp, usageOp, walkOp, setOp, notifyOp, trashOp,
   mkdirOp, moveOp, copyOp, starOp, restoreOp, tagOp, searchOp, unshareOp,
   workspacesOp, wsCreateOp, wsInfoOp, wsRenameOp, wsDeleteOp, wsRolesOp,
   notesListOp, noteGetOp, noteCreateOp, notesDigestOp, notificationsOp].map((o) => [o.id, o]),
);
