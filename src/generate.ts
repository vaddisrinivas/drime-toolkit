// `node proof/parity/generate.ts` — compiles YAML recipes and emits the registry
// as a build artifact (dist/registry.gen.json). Law 3: this output is gitignored.
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { registry } from "./registry.ts";
import { publicRegistry } from "./surface-data.ts";

const out = join(import.meta.dirname, "dist");
await mkdir(out, { recursive: true });
await writeFile(join(out, "registry.gen.json"), JSON.stringify(publicRegistry(), null, 2));
console.log(`compiled ${registry.length} recipes -> dist/registry.gen.json (artifact, gitignored)`);
for (const f of registry) console.log(`  ${f.id.padEnd(16)} ${f.effects.padEnd(6)} steps: ${f.run.ops.join(" -> ")}`);
