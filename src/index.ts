// Public entry point. Consumers import the engine from here and extend it by
// composition — registering their own ops via run(..., { extraOps }) — without
// forking or editing the engine. This is how a downstream layer adds capabilities.
export { run, resolveProvider, builtinOps } from "./kernel.ts";
export type { RunOpts, RunResult } from "./kernel.ts";
export { ops } from "./ops.ts";
export type { Op, OpCtx, Payload, Provider } from "./ops.ts";
export { customOps } from "./custom-ops.ts";
export { compileOne, compileRecipes } from "./compile.ts";
export { toJsonSchema } from "./jsonschema.ts";
export { publicRegistry, jsonSafe } from "./surface-data.ts";
export * from "./types.ts"; // Host, Effects, Feature, NormStep, RunSpec, pipeline, schemaOf, flattenOps
export { registry, byId, RECIPES_DIR } from "./registry.ts";
// the Drime Cloud client (official endpoints), for surfaces/actions that talk to the live API
export { createDrime, drimeFromEnv, DrimeError } from "./sdk/index.ts";
export type { Drime, DrimeOptions, FileEntry } from "./sdk/index.ts";
// surfaces — generic over an injected registry + ops, so a wrapper composes public∪private
export { buildCli } from "./surfaces/cli.ts";
export { buildMcp } from "./surfaces/mcp.ts";
export { generateUi, uiHtml } from "./surfaces/ui.ts";
export { generateExtension } from "./surfaces/extension.ts";
