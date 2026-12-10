// Transpile src/**/*.ts -> dist/**/*.js (ESM, types stripped) so the package is
// consumable from node_modules (Node won't type-strip .ts under node_modules).
// Preserves file structure, rewrites relative .ts import specifiers to .js, and
// copies the recipe corpus so RECIPES_DIR (import.meta.dirname/recipes) still resolves.
import { readdirSync, statSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { transformSync } from "esbuild";

const SRC = "src", DIST = "dist";
rmSync(DIST, { recursive: true, force: true });

function rewrite(code) {
  return code
    .replace(/(\bfrom\s*["'])(\.[^"']+?)\.ts(["'])/g, "$1$2.js$3")
    .replace(/(import\(\s*["'])(\.[^"']+?)\.ts(["']\s*\))/g, "$1$2.js$3");
}
function walk(d) {
  for (const e of readdirSync(d)) {
    const p = join(d, e);
    if (statSync(p).isDirectory()) { if (e !== "recipes") walk(p); continue; }
    if (!p.endsWith(".ts") || p.endsWith(".test.ts") || p.endsWith(".d.ts")) continue;
    const out = rewrite(transformSync(readFileSync(p, "utf8"), { loader: "ts", format: "esm", target: "node20" }).code);
    const dp = join(DIST, relative(SRC, p).replace(/\.ts$/, ".js"));
    mkdirSync(dirname(dp), { recursive: true });
    writeFileSync(dp, out);
  }
}
walk(SRC);
cpSync(join(SRC, "recipes"), join(DIST, "recipes"), { recursive: true });
console.log("built dist/ from src/");
