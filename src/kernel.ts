// KERNEL: the one runtime every surface calls. Validates input against the
// feature's schema, applies the uniform effects gate, then executes the step tree
// — ops, `foreach` loops and `when` branches — resolving the best provider per op
// for the current host (the capability router). `{{path}}` templates in a step's
// `with` are resolved against {input, payload, vars, item}; no arbitrary code runs.
import { NO_TOKEN, ops, type Op, type OpCtx, type Payload } from "./ops.ts";
import { customOps } from "./custom-ops.ts";
import { schemaOf, type Feature, type Host, type NormStep } from "./types.ts";
import type { Drime } from "./sdk/index.ts";

/** The built-in verb set. Callers may register more via RunOpts.extraOps, so the
 *  engine is extended by composition — no fork, no edits to this file. */
export const builtinOps: Record<string, Op> = { ...ops, ...customOps };

export type RunOpts = {
  host: Host;
  bridge?: string;
  outDir?: string;
  drime?: Drime; // live SDK client; when present, `api` providers hit the real Drime API
  requireLive?: boolean; // fail instead of simulating when there is no client (the shipped surfaces)
  extraOps?: Record<string, Op>; // additional ops to register for this run
  confirm?: (f: Feature, input: any) => boolean | Promise<boolean>;
  log?: (m: string) => void;
};

export type RunResult = {
  ok: boolean;
  feature: string;
  host: Host;
  providersUsed: Record<string, string>;
  result: Payload;
  log: string[];
  error?: string;
};

export function resolveProvider(opId: string, host: Host, ctx: OpCtx, opsMap: Record<string, Op> = builtinOps) {
  const op = opsMap[opId];
  if (!op) throw new Error(`unknown op: ${opId}`);
  return op.providers.find((pr) => pr.supports(host, ctx));
}

type Scope = { input: any; payload: Payload; vars: Record<string, any>; item?: any };

function lookup(path: string, scope: Scope): any {
  let cur: any = { input: scope.input, payload: scope.payload, vars: scope.vars, item: scope.item };
  for (const k of path.trim().split(".")) {
    if (cur == null) break;
    cur = cur[k];
  }
  return cur;
}

/** Resolve one operand of a `when` comparison: literal or dot-path. */
function operand(tok: string, scope: Scope): any {
  if (/^-?\d+(\.\d+)?$/.test(tok)) return Number(tok);
  if (tok === "true") return true;
  if (tok === "false") return false;
  if (tok === "null") return null;
  const q = tok.match(/^'([^']*)'$/) || tok.match(/^"([^"]*)"$/);
  if (q) return q[1];
  return lookup(tok, scope);
}

/**
 * Evaluate a `when:` expression. The whole branching grammar is three comparisons
 * (`==`, `>`, `<`) over literals and dot-paths, plus bare truthiness (`input.dryRun`).
 * No arbitrary code runs. Any other operator (`!=`, `>=`, `<=`, `&&`, …) is rejected
 * on purpose: keep recipe conditions trivial, and push real logic into an op.
 */
function evalExpr(expr: string, scope: Scope): boolean {
  const m = expr.match(/^(.+?)\s*([=!<>]=?)\s*(.+)$/);
  if (!m) return !!lookup(expr, scope);
  const a = operand(m[1].trim(), scope);
  const b = operand(m[3].trim(), scope);
  // JS says null < 7 is true: a missing value (e.g. a file with no date) must match neither side
  if (m[2] !== "==" && (a == null || b == null)) return false;
  switch (m[2]) {
    case "==": return a === b;
    case ">": return a > b;
    case "<": return a < b;
    default: throw new Error(`when: unsupported operator "${m[2]}" in "${expr}" — use ==, > or <`);
  }
}

/** Resolve {{path}} templates in a step's `with`. A lone {{path}} keeps its raw type. */
function resolveWith(obj: any, scope: Scope): any {
  if (typeof obj === "string") {
    const whole = obj.match(/^\{\{\s*([^}]+?)\s*\}\}$/);
    if (whole) return lookup(whole[1], scope);
    return obj.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, p) => String(lookup(p, scope) ?? ""));
  }
  if (Array.isArray(obj)) return obj.map((v) => resolveWith(v, scope));
  if (obj && typeof obj === "object") return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveWith(v, scope)]));
  return obj;
}

/** Returns true when a `stop` step fired, so callers unwind the whole pipeline. */
async function execSteps(steps: NormStep[], ctx: OpCtx, scope: Scope, opsMap: Record<string, Op>): Promise<boolean> {
  for (const st of steps) {
    if (st.kind === "stop") {
      ctx.log("stop: early return");
      return true;
    } else if (st.kind === "op") {
      const prov = resolveProvider(st.op, ctx.host, ctx, opsMap);
      if (!prov) throw new Error(`op '${st.op}' has no provider for host '${ctx.host}'`);
      if (ctx.requireLive && !ctx.drime && !prov.offline) throw new Error(NO_TOKEN);
      ctx.providersUsed[st.op] = prov.name;
      const cfg = st.with ? resolveWith(st.with, scope) : undefined;
      scope.payload = await prov.run(ctx, scope.payload, scope.input, cfg);
      if (st.as) scope.vars[st.as] = scope.payload;
    } else if (st.kind === "when") {
      if (evalExpr(st.expr, scope)) {
        if (await execSteps(st.do, ctx, scope, opsMap)) return true;
      }
    } else if (st.kind === "foreach") {
      const list = lookup(st.list, scope);
      if (Array.isArray(list)) {
        let i = 0;
        for (const item of list) {
          if (++i > 100000) throw new Error("foreach exceeded 100k iterations");
          // child scope re-binds `item` each pass; thread payload back so accumulators
          // (moved/starred/trashed/…) survive across iterations and reach the parent.
          const child: Scope = { ...scope, item, vars: { ...scope.vars, [st.as]: item }, payload: scope.payload };
          const stopped = await execSteps(st.do, ctx, child, opsMap);
          scope.payload = child.payload;
          if (stopped) return true;
        }
      }
    }
  }
  return false;
}

export async function run(feature: Feature, rawInput: unknown, opts: RunOpts): Promise<RunResult> {
  const log: string[] = [];
  const emit = (m: string) => {
    log.push(m);
    opts.log?.(m);
  };
  const providersUsed: Record<string, string> = {};
  const ctx: OpCtx = { host: opts.host, log: emit, bridge: opts.bridge, outDir: opts.outDir, drime: opts.drime, requireLive: opts.requireLive, vars: {}, providersUsed };
  const base = { feature: feature.id, host: opts.host };

  const opsMap = opts.extraOps ? { ...builtinOps, ...opts.extraOps } : builtinOps;
  // all-or-nothing: refuse before any step runs when this host cannot run every op
  const missing = feature.run.ops.find((op) => !resolveProvider(op, opts.host, ctx, opsMap));
  if (missing) {
    return { ...base, ok: false, providersUsed, result: {}, log, error: `op '${missing}' has no provider for host '${opts.host}'` };
  }

  const parsed = schemaOf(feature).safeParse(rawInput ?? {});
  if (!parsed.success) {
    return { ...base, ok: false, providersUsed, result: {}, log, error: "invalid input: " + JSON.stringify(parsed.error.issues.map((i) => ({ path: i.path, msg: i.message }))) };
  }
  const input = parsed.data as any;

  if (feature.effects !== "read" && opts.confirm) {
    let refusal = "cancelled by confirm gate";
    let ok = false;
    try {
      ok = await opts.confirm(feature, input);
    } catch (e: any) {
      refusal = e.message;
    }
    if (!ok) return { ...base, ok: false, providersUsed, result: {}, log, error: refusal };
  }

  const scope: Scope = { input, payload: {}, vars: {} };
  try {
    await execSteps(feature.run.steps, ctx, scope, opsMap);
    return { ...base, ok: true, providersUsed, result: scope.payload, log };
  } catch (e: any) {
    return { ...base, ok: false, providersUsed, result: scope.payload, log, error: e.message };
  }
}
