// The serializable projection of the registry that client surfaces (UI, extension)
// embed. Same data the server-side surfaces (CLI, MCP) read directly.
import { registry, type Feature } from "./registry.ts";
import { toJsonSchema } from "./jsonschema.ts";

export type PublicFeature = {
  id: string;
  group: string;
  name: string;
  summary: string;
  effects: string;
  examples: string[];
  providers: string[];
  needs: string[];
  schema: any; // JSON Schema of args+options
};

export function publicRegistry(reg: Feature[] = registry): PublicFeature[] {
  return reg.map((f) => ({
    id: f.id,
    group: f.group,
    name: f.name,
    summary: f.summary,
    effects: f.effects,
    examples: f.examples,
    providers: f.providers,
    needs: f.needs,
    schema: toJsonSchema(f),
  }));
}

/** Run results for JSON transports: raw bytes are never serialised as an object. */
export function jsonSafe(result: Record<string, any>): Record<string, any> {
  const { bytes, ...rest } = result;
  if (bytes === undefined || rest.view || rest.location) return rest;
  return { ...rest, bytesBase64: Buffer.from(bytes).toString("base64") };
}
