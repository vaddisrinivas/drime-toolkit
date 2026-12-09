// SURFACE 1 — CLI. A loop over the registry. No per-feature code.
import { registry, type Feature, type Host } from "../registry.ts";
import { run, type RunResult } from "../kernel.ts";
import type { Op } from "../ops.ts";

export function buildCli(reg: Feature[] = registry, opts: { extraOps?: Record<string, Op>; drime?: any } = {}) {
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

      // generic parse: positionals bind to declared arg keys in order; --x y are flags
      const positional: string[] = [];
      const flags: Record<string, any> = {};
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a.startsWith("--")) {
          const key = a.slice(2);
          const next = rest[i + 1];
          if (next === undefined || next.startsWith("--")) flags[key] = true;
          else {
            flags[key] = next;
            i++;
          }
        } else positional.push(a);
      }
      const argKeys = Object.keys((f.args as any).shape);
      const input: Record<string, any> = { ...flags };
      argKeys.forEach((k, i) => {
        if (positional[i] !== undefined) input[k] = positional[i];
      });
      const host: Host = hostOverride ?? (flags.host as Host) ?? "cli";
      delete input.host;
      const skip = !!flags.yes;
      delete input.yes;

      return run(f, input, {
        host,
        bridge: process.env.DRIME_BRIDGE,
        extraOps: opts.extraOps,
        drime: opts.drime,
        confirm: async (feat) => {
          if (skip) return true;
          process.stdout.write(`  [confirm] ${feat.effects} op "${feat.id}" — proceeding (proof auto-yes; real CLI prompts here)\n`);
          return true;
        },
        log: (m) => process.stdout.write("  " + m + "\n"),
      });
    },
  };
}
