// SURFACE 2 — MCP. The same loop. Each feature -> one tool, schema + annotations
// derived straight from the registry entry. A real server wraps callTool() in the
// MCP SDK transport; the projection itself is this.
import { registry, type Feature, type Host } from "../registry.ts";
import { run } from "../kernel.ts";
import { toJsonSchema } from "../jsonschema.ts";
import type { Op } from "../ops.ts";

export function buildMcp(reg: Feature[] = registry, opts: { extraOps?: Record<string, Op>; drime?: any; requireLive?: boolean } = {}) {
  const index = new Map(reg.map((f) => [f.id, f] as const));
  const tools = reg.map((f) => ({
    name: f.id,
    description: f.summary + (f.examples[0] ? `\nExample: ${f.examples[0]}` : ""),
    inputSchema: toJsonSchema(f),
    annotations: {
      readOnlyHint: f.effects === "read",
      destructiveHint: f.effects === "destructive",
    },
  }));

  return {
    tools,
    listTools: () => tools,
    exposes: (id: string) => index.has(id),
    async callTool(id: string, input: unknown, host: Host = "daemon") {
      const f = index.get(id);
      if (!f) throw new Error(`unknown tool: ${id}`);
      // The MCP host enforces its own approval via destructiveHint; the kernel gate
      // is the uniform backstop (auto-yes here).
      return run(f, input, { host, bridge: process.env.DRIME_BRIDGE, extraOps: opts.extraOps, drime: opts.drime, requireLive: opts.requireLive, confirm: () => true });
    },
  };
}
