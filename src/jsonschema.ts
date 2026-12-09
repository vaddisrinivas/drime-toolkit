// zod -> JSON Schema, used by MCP (inputSchema) and UI/extension (form fields).
// zod v4 ships this natively; we keep a tiny fallback so the proof never hard-fails.
import { z } from "zod";
import { schemaOf, type Feature } from "./types.ts";

export function toJsonSchema(f: Feature): any {
  const schema = schemaOf(f);
  const anyZ = z as any;
  if (typeof anyZ.toJSONSchema === "function") {
    try {
      return anyZ.toJSONSchema(schema);
    } catch {
      /* fall through */
    }
  }
  const props: Record<string, any> = {};
  const required: string[] = [];
  for (const [k, v] of Object.entries((schema as any).shape as Record<string, any>)) {
    props[k] = describeField(v);
    const hasDefault = (v as any)?._def?.defaultValue !== undefined || (v as any)?.def?.defaultValue !== undefined;
    if (!hasDefault) required.push(k);
  }
  return { type: "object", properties: props, required };
}

function describeField(v: any): any {
  const name = (v?._def?.typeName ?? v?.def?.type ?? "").toString().toLowerCase();
  if (name.includes("number")) return { type: "number" };
  if (name.includes("boolean")) return { type: "boolean" };
  if (name.includes("enum")) return { type: "string", enum: v?._def?.values ?? v?.options ?? [] };
  return { type: "string" };
}
