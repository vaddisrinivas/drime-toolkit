// The registry is now COMPILED FROM YAML (recipes/*.yaml), not written inline.
// Features are config; this file just runs the compiler and re-exports the types,
// so every importer (surfaces, kernel, tests) is unchanged.
import { join } from "node:path";
import { compileRecipes } from "./compile.ts";
import type { Feature } from "./types.ts";

export * from "./types.ts"; // Host, Effects, Feature, RunSpec, pipeline, schemaOf

export const RECIPES_DIR = join(import.meta.dirname, "recipes");
export const registry: Feature[] = compileRecipes(RECIPES_DIR);
export const byId = (id: string) => registry.find((f) => f.id === id);
