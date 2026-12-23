// SURFACE 1 — CLI. A loop over the registry. No per-feature code.
import { createInterface } from "node:readline/promises";
import { registry, type Feature, type Host } from "../registry.ts";
import { run, type RunResult } from "../kernel.ts";
import { toJsonSchema } from "../jsonschema.ts";
import type { Op } from "../ops.ts";

/** Positionals bind to declared args in order; flags are `--k v` or `--k=v`. Nothing is silently ignored. */
function parseArgv(f: Feature, rest: string[]): Record<string, any> {
  const props = toJsonSchema(f).properties ?? {};
  const positional: string[] = [];
  const input: Record<string, any> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const key = a.slice(2, eq < 0 ? undefined : eq);
    if (!Object.hasOwn(props, key) && key !== "yes" && key !== "host") throw new Error(`unknown flag --${key}`);
    const next = rest[i + 1];
    if (eq >= 0) input[key] = a.slice(eq + 1);
    else if (key === "yes" || props[key]?.type === "boolean") {
      // a switch takes the next token only when it is literally true/false, so it can't swallow a folder
      if (next === "true" || next === "false") {
        input[key] = next;
        i++;
      } else input[key] = true;
    } else {
      if (next === undefined || next.startsWith("--")) throw new Error(`flag --${key} needs a value`);
      input[key] = next;
      i++;
    }
  }
  const argKeys = Object.keys((f.args as any).shape).filter((k) => !(k in input));
  if (positional.length > argKeys.length) throw new Error(`unexpected argument: ${positional[argKeys.length]}`);
  positional.forEach((v, i) => (input[argKeys[i]] = v));
  return input;
}

/** Destructive commands really ask; without a terminal to ask on, they refuse. */
async function confirmDestructive(feat: Feature): Promise<boolean> {
  if (feat.effects !== "destructive") return true;
  if (!process.stdin.isTTY) throw new Error(`"${feat.id}" is destructive and there is no terminal to confirm on: pass --yes`);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(`destructive: run "${feat.id}"? [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

export function buildCli(reg: Feature[] = registry, opts: { extraOps?: Record<string, Op>; drime?: any; requireLive?: boolean } = {}) {
  const index = new Map<string, Feature>();
  for (const f of reg) index.set(`${f.group} ${f.name}`, f);

  return {
    exposes: (id: string) => reg.some((f) => f.id === id),

    help() {
      const lines = ["drime — commands (generated from the registry)\n"];
      for (const f of reg) lines.push("  " + `${f.group} ${f.name}`.padEnd(22) + f.effects.padEnd(12) + f.summary);
      lines.push("\n  flags: --<option> <value> | --yes (skip confirm) | --host <cli|browser|extension|daemon>");
      return lines.join("\n");
    },

    async run(argv: string[], hostOverride?: Host): Promise<RunResult | { ok: false; error: string; log: string[] }> {
      const [group, name, ...rest] = argv;
      const f = index.get(`${group} ${name}`);
      if (!f) return { ok: false, error: `no such command: ${group ?? ""} ${name ?? ""}`.trim(), log: [] };

      let input: Record<string, any>;
      try {
        input = parseArgv(f, rest);
      } catch (e: any) {
        return { ok: false, error: e.message, log: [] };
      }
      const host: Host = hostOverride ?? (input.host as Host) ?? "cli";
      const skip = String(input.yes) === "true";
      delete input.host;
      delete input.yes;

      return run(f, input, {
        host,
        bridge: process.env.DRIME_BRIDGE,
        extraOps: opts.extraOps,
        drime: opts.drime,
        requireLive: opts.requireLive,
        confirm: (feat) => skip || confirmDestructive(feat),
        // stderr, so stdout holds only the result
        log: (m) => process.stderr.write("  " + m + "\n"),
      });
    },
  };
}
