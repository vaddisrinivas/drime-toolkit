// Fail if any src/ file imports something outside: relative paths inside the repo,
// node builtins, or packages declared in package.json.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, relative, dirname } from "node:path";
import { builtinModules } from "node:module";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
const builtins = new Set(builtinModules);
const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;

const files = [];
(function walk(d) {
  for (const e of readdirSync(d)) {
    const p = join(d, e);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|mts|js|mjs)$/.test(e)) files.push(p);
  }
})(join(root, "src"));

const bad = [];
for (const f of files) {
  const text = readFileSync(f, "utf8");
  for (const m of text.matchAll(re)) {
    const spec = m[1];
    let why = null;
    if (spec.startsWith(".")) {
      const rel = relative(root, resolve(dirname(f), spec));
      if (rel.startsWith("..")) why = "relative import escapes the repo";
    } else if (spec.startsWith("/")) why = "absolute path import";
    else if (spec.startsWith("node:")) { /* ok */ }
    else {
      const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      if (!builtins.has(name) && !declared.has(name)) why = `package "${name}" not in package.json`;
    }
    if (why) bad.push(`${relative(root, f)}: "${spec}" — ${why}`);
  }
}
if (bad.length) { console.error("FAIL: src/ is not standalone:\n" + bad.join("\n")); process.exit(1); }
console.log(`OK: ${files.length} files, all imports resolve inside the repo, node, or package.json.`);
