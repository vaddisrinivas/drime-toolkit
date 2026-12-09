// Shared types for the registry. Kept separate so the compiler and the ops layer
// can import them without a cycle through registry.ts (which runs the compiler).
import { z } from "zod";

export type Host = "cli" | "daemon" | "browser" | "extension";
export type Effects = "read" | "write" | "destructive";

// A normalized step. Recipes are pipelines of these; `foreach`/`when` give the
// control flow that 73% of the corpus needs, without arbitrary code.
export type NormStep =
  | { kind: "op"; op: string; custom?: boolean; as?: string; with?: Record<string, any> }
  | { kind: "foreach"; list: string; as: string; do: NormStep[] }
  | { kind: "when"; expr: string; do: NormStep[] }
  | { kind: "stop" }; // early return: halt the pipeline, return the payload built so far

export type RunSpec = { steps: NormStep[]; ops: string[] }; // ops = flattened op ids (display/parity)

/** Back-compat helper: a flat pipeline of bare op names. */
export const pipeline = (...names: string[]): RunSpec => ({
  steps: names.map((op) => ({ kind: "op", op }) as NormStep),
  ops: names,
});

export type Feature = {
  id: string;
  group: string;
  name: string;
  summary: string;
  examples: string[];
  effects: Effects;
  needs: string[];
  providers: string[];
  args: z.ZodObject<any>;
  options: z.ZodObject<any>;
  run: RunSpec;
};

/** The combined input schema a surface renders / validates. One schema, every surface. */
export const schemaOf = (f: Feature) =>
  z.object({ ...(f.args.shape as object), ...(f.options.shape as object) });

/** Flatten a step tree to the op ids it references (for parity + display). */
export function flattenOps(steps: NormStep[]): string[] {
  const out: string[] = [];
  for (const s of steps) {
    if (s.kind === "op") out.push(s.op);
    else if (s.kind === "foreach" || s.kind === "when") out.push(...flattenOps(s.do));
    // `stop` references no op
  }
  return out;
}
