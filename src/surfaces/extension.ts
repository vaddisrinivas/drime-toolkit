// SURFACE 4 — Browser extension. Also a *generator*. It reuses the SAME AUTOFORM
// and the SAME registry as the UI; only the shell (MV3 manifest) + host differ.
// This is the proof that "UI" and "extension" are not two codebases — they are two
// projections of one source.
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { publicRegistry } from "../surface-data.ts";
import { uiHtml, uiScript } from "./ui.ts";

export async function generateExtension(outDir: string, runUrl = "http://127.0.0.1:8787/run") {
  await mkdir(outDir, { recursive: true });
  const reg = publicRegistry();

  const manifest = {
    manifest_version: 3,
    name: "drime-toolkit",
    version: "0.0.0",
    description: "Every drime-toolkit feature, generated into a popup.",
    action: { default_popup: "popup.html" },
    permissions: ["storage"],
    host_permissions: [`${new URL(runUrl).origin}/*`], // the local `drime ui` server
  };

  await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  await writeFile(join(outDir, "registry.json"), JSON.stringify(reg, null, 2));
  // the popup only draws forms; `drime ui` runs them
  await writeFile(join(outDir, "popup.js"), uiScript("extension", runUrl, reg));
  await writeFile(join(outDir, "popup.html"), uiHtml("drime-toolkit — Extension", "extension", runUrl, reg, "popup.js"));

  return { dir: outDir, ids: reg.map((r) => r.id) };
}
