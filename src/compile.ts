// RECIPE COMPILER: YAML (source) -> Feature[] (the registry the surfaces consume).
// Supports nested field types (array/object) and a `custom:` step escape hatch.
// Validates every recipe (meta-schema + field shapes + step/op existence) and fails
// the build on anything malformed — the registry contract is enforced here.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { flattenOps, type Feature, type NormStep } from "./types.ts";
import { ops } from "./ops.ts";
import { customOps } from "./custom-ops.ts";

// ---- the declarative, recursive field spec authors write in YAML ----
type FieldSpecT = {
  type: "string" | "number" | "boolean" | "enum" | "array" | "object";
  values?: string[]; // enum
  items?: FieldSpecT; // array element
  fields?: Record<string, FieldSpecT>; // object members
  default?: any;
  min?: number;
  max?: number;
  desc?: string;
  optional?: boolean;
};

const FieldSpec: z.ZodType<FieldSpecT> = z.lazy(() =>
  z.object({
    type: z.enum(["string", "number", "boolean", "enum", "array", "object"]),
    values: z.array(z.string()).optional(),
    items: FieldSpec.optional(),
    fields: z.record(z.string(), FieldSpec).optional(),
    default: z.any().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    desc: z.string().optional(),
    optional: z.boolean().optional(),
  }),
);

// ---- a step: bare op name | custom op | parameterized op | foreach | when ----
type StepYaml =
  | string
  | { custom: string; as?: string; with?: Record<string, any> }
  | { op: string; as?: string; with?: Record<string, any> }
  | { foreach: string; as?: string; do: StepYaml[] }
  | { when: string; do: StepYaml[] }
  | { stop: true };

const StepSpec: z.ZodType<StepYaml> = z.lazy(() =>
  z.union([
    z.string(),
    z.object({ custom: z.string(), as: z.string().optional(), with: z.record(z.string(), z.any()).optional() }),
    z.object({ op: z.string(), as: z.string().optional(), with: z.record(z.string(), z.any()).optional() }),
    z.object({ foreach: z.string(), as: z.string().optional(), do: z.array(StepSpec) }),
    z.object({ when: z.string(), do: z.array(StepSpec) }),
    z.object({ stop: z.literal(true) }),
  ]),
);

function normalizeSteps(steps: StepYaml[]): NormStep[] {
  return steps.map((s): NormStep => {
    if (typeof s === "string") return { kind: "op", op: s };
    if ("stop" in s) return { kind: "stop" };
    if ("custom" in s) return { kind: "op", op: s.custom, custom: true, as: s.as, with: s.with };
    if ("op" in s) return { kind: "op", op: s.op, as: s.as, with: s.with };
    if ("foreach" in s) return { kind: "foreach", list: s.foreach, as: s.as ?? "item", do: normalizeSteps(s.do) };
    return { kind: "when", expr: s.when, do: normalizeSteps(s.do) };
  });
}

function validateSteps(steps: NormStep[], file: string, extra: Set<string>) {
  const knownOps = new Set([...Object.keys(ops), ...extra]);
  const knownCustom = new Set([...Object.keys(customOps), ...extra]);
  for (const s of steps) {
    if (s.kind === "stop") continue;
    if (s.kind === "op") {
      if (s.custom) {
        if (!knownCustom.has(s.op)) throw new Error(`${file}: custom step "${s.op}" not found (registered: ${[...knownCustom].join(", ") || "none"})`);
      } else if (!knownOps.has(s.op)) {
        throw new Error(`${file}: step "${s.op}" is not a known op (have: ${[...knownOps].join(", ")}); for recipe-specific logic use "- custom: ${s.op}"`);
      }
    } else {
      validateSteps(s.do, file, extra);
    }
  }
}

// ---- the meta-schema every recipe doc must satisfy ----
const RecipeDoc = z.object({
  id: z.string().regex(/^[a-z0-9]+\.[a-z0-9-]+$/, "id must look like group.name"),
  group: z.string().optional(),
  summary: z.string().min(1),
  examples: z.array(z.string()).default([]),
  effects: z.enum(["read", "write", "destructive"]),
  needs: z.array(z.string()).default([]),
  providers: z.array(z.string()).default([]),
  args: z.record(z.string(), FieldSpec).default({}),
  options: z.record(z.string(), FieldSpec).default({}),
  steps: z.array(StepSpec).min(1, "a recipe needs at least one step"),
});

// string inputs (from CLI flags / form fields) coerce into arrays/objects
const toArray = (v: unknown) => (typeof v === "string" ? (v.trim() === "" ? [] : v.split(",").map((s) => s.trim())) : v);
const toObject = (v: unknown) => {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (t === "") return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return v; // let zod report the shape error
  }
};

// z.coerce.boolean() is Boolean(v), which turns "false" into true: accept only explicit spellings
const BOOL_WORDS: Record<string, boolean> = { true: true, "1": true, yes: true, false: false, "0": false, no: false, "": false };
const toBoolean = (v: unknown) => (typeof v === "string" ? (BOOL_WORDS[v.toLowerCase()] ?? v) : v);

/** Core zod for a type, WITHOUT describe/default/optional (used for array items too). */
function baseZod(spec: FieldSpecT, key: string, file: string): z.ZodTypeAny {
  switch (spec.type) {
    case "string":
      return z.string();
    case "number": {
      let n = z.coerce.number();
      if (spec.min !== undefined) n = n.min(spec.min);
      if (spec.max !== undefined) n = n.max(spec.max);
      return n;
    }
    case "boolean":
      return z.preprocess(toBoolean, z.boolean());
    case "enum":
      if (!spec.values?.length) throw new Error(`${file}: field "${key}" type enum needs a values: [...] list`);
      return z.enum(spec.values as [string, ...string[]]);
    case "array":
      if (!spec.items) throw new Error(`${file}: field "${key}" type array needs items:`);
      return z.preprocess(toArray, z.array(baseZod(spec.items, key + "[]", file)));
    case "object":
      if (!spec.fields) throw new Error(`${file}: field "${key}" type object needs fields:`);
      return z.preprocess(
        toObject,
        z.object(Object.fromEntries(Object.entries(spec.fields).map(([k, v]) => [k, fieldToZod(v, `${key}.${k}`, file)]))),
      );
    default:
      throw new Error(`${file}: field "${key}" has unknown type "${(spec as any).type}"`);
  }
}

/** Full field = base + describe + default/optional, with default-shape validation. */
function fieldToZod(spec: FieldSpecT, key: string, file: string): z.ZodTypeAny {
  let s = baseZod(spec, key, file);
  if (spec.desc) s = s.describe(spec.desc);
  if (spec.default !== undefined) {
    if (spec.type === "enum" && !spec.values!.includes(spec.default)) throw new Error(`${file}: field "${key}" default "${spec.default}" is not one of ${JSON.stringify(spec.values)}`);
    if (spec.type === "array" && !Array.isArray(spec.default)) throw new Error(`${file}: field "${key}" array default must be a list`);
    if (spec.type === "object" && (typeof spec.default !== "object" || Array.isArray(spec.default))) throw new Error(`${file}: field "${key}" object default must be a map`);
    s = s.default(spec.default);
  } else if (spec.optional) {
    s = s.optional();
  }
  return s;
}

const mapFields = (rec: Record<string, FieldSpecT>, file: string) =>
  Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, fieldToZod(v, k, file)]));

/** Compile one recipe document. Throws a precise error on anything invalid. */
export function compileOne(text: string, filename = "<inline>", opts: { lenient?: boolean; extraOps?: string[] | Record<string, unknown> } = {}): Feature {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e: any) {
    throw new Error(`${filename}: YAML parse error: ${e.message}`);
  }
  const p = RecipeDoc.safeParse(raw);
  if (!p.success) {
    throw new Error(`${filename}: invalid recipe: ` + JSON.stringify(p.error.issues.map((i) => ({ path: i.path.join("."), msg: i.message }))));
  }
  const d = p.data;

  // normalize + validate steps against the shared ops and the custom-op registry
  const steps = normalizeSteps(d.steps as StepYaml[]);
  const extra = new Set(Array.isArray(opts.extraOps) ? opts.extraOps : Object.keys(opts.extraOps ?? {}));
  if (!opts.lenient) validateSteps(steps, filename, extra);

  return {
    id: d.id,
    group: d.group ?? d.id.split(".")[0],
    name: d.id.split(".")[1],
    summary: d.summary,
    examples: d.examples,
    effects: d.effects,
    needs: d.needs,
    providers: d.providers,
    args: z.object(mapFields(d.args, filename)),
    options: z.object(mapFields(d.options, filename)),
    run: { steps, ops: flattenOps(steps) },
  };
}

/** Compile every *.yaml in a directory into the registry. */
export function compileRecipes(dir: string, opts: { extraOps?: string[] | Record<string, unknown> } = {}): Feature[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort();
  const feats = files.map((f) => compileOne(readFileSync(join(dir, f), "utf8"), f, { extraOps: opts.extraOps }));
  const seen = new Set<string>();
  for (const f of feats) {
    if (seen.has(f.id)) throw new Error(`duplicate recipe id: ${f.id}`);
    seen.add(f.id);
  }
  return feats;
}
