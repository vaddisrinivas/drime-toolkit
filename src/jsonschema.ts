// zod -> JSON Schema, used by MCP (inputSchema) and UI/extension (form fields).
// zod v4 ships this natively; recipe field types (string/number/boolean/enum/
// array/object + defaults) are all representable, so we call it directly.
import { z } from "zod";
import { schemaOf, type Feature } from "./types.ts";

export function toJsonSchema(f: Feature): any {
  return (z as any).toJSONSchema(schemaOf(f));
}
