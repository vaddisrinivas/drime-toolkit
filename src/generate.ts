// `npm run generate` — compile the recipes and emit every generated surface as a
// build artifact under ./generated/ (gitignored):
//   generated/registry.json   the compiled registry
//   generated/ui/index.html   the web UI (same page `npm run ui` serves)
//   generated/extension/      the unpacked browser extension (Load unpacked in Chrome)
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { registry } from "./registry.ts";
import { publicRegistry } from "./surface-data.ts";
import { generateUi } from "./surfaces/ui.ts";
import { generateExtension } from "./surfaces/extension.ts";

const out = join(import.meta.dirname, "..", "generated");
await mkdir(out, { recursive: true });
await writeFile(join(out, "registry.json"), JSON.stringify(publicRegistry(), null, 2));
const ui = await generateUi(join(out, "ui"));
const ext = await generateExtension(join(out, "extension"));

console.log(`compiled ${registry.length} recipes -> ${out} (artifact, gitignored)`);
console.log(`  web UI     -> ${ui.file}`);
console.log(`  extension  -> ${ext.dir}  (chrome://extensions -> Developer mode -> Load unpacked)`);
console.log(`  the extension/UI post to the bridge at http://localhost:8787/run — run \`npm run ui\` to serve it`);
