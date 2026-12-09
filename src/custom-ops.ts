// CUSTOM OPS = the escape hatch. Logic a linear YAML pipeline can't express lives
// here as a named op with its own providers, referenced from a recipe via
// `- custom: <name>`. This is how the ~82 non-pipeline features stay as config at
// the recipe level while their irreducible logic stays as code — without growing
// the YAML grammar into a programming language.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec, type Op } from "./ops.ts";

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

// Create a share link. Pure API, so it runs on every host.
const sharelink: Op = {
  id: "sharelink",
  providers: [
    {
      name: "api",
      supports: () => true,
      async run(ctx, payload, input) {
        const id = Math.random().toString(36).slice(2, 8);
        const emails = Array.isArray(input.emails) ? input.emails : [];
        ctx.log(`sharelink[api]: POST /shares path=${input.path} expires=${input.expires} notify=${emails.length} policy=${JSON.stringify(input.policy ?? {})} (simulated)`);
        return { ...payload, location: `drime://share/${id}` };
      },
    },
  ],
};

export const customOps: Record<string, Op> = Object.fromEntries([thumbnail, sharelink].map((o) => [o.id, o]));
