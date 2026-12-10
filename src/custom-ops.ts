// CUSTOM OPS = the escape hatch. Logic a linear YAML pipeline can't express lives
// here as a named op with its own providers, referenced from a recipe via
// `- custom: <name>`. This is how the ~82 non-pipeline features stay as config at
// the recipe level while their irreducible logic stays as code — without growing
// the YAML grammar into a programming language.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec, type Op } from "./ops.ts";
import { buildView } from "./viewers.ts";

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

export const customOps: Record<string, Op> = Object.fromEntries([thumbnail, sharelink, render].map((o) => [o.id, o]));
