import { Ajv } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Guard } from "../../../src/guard.js";

const options = {
  strict: true, strictRequired: false, strictTuples: false, allowUnionTypes: true,
  ownProperties: true, addUsedSchema: false,
} as const;
const draft7 = new Ajv(options);
const draft2020 = new Ajv2020.Ajv2020(options);
addFormats.default(draft7);
addFormats.default(draft2020);

export function compileSchema(schema: Record<string, unknown>) {
  const dialect = schema.$schema;
  const ajv = dialect === "http://json-schema.org/draft-07/schema#" ? draft7 : draft2020;
  if (ajv === draft2020 && dialect !== undefined && dialect !== "https://json-schema.org/draft/2020-12/schema") {
    throw new Error("Unsupported JSON Schema dialect");
  }
  if (JSON.stringify(schema).length > 64 * 1024) throw new Error("Tool schema exceeds size limit");
  const copy = structuredClone(schema);
  const validate = ajv.compile(copy);
  ajv.removeSchema(copy);
  if ("$async" in validate) throw new Error("Asynchronous tool schemas are unsupported");
  return validate;
}

const guard = new Guard();

export function outputAllowed(value: CallToolResult, strict: boolean): boolean {
  const opaque = new Set<object>();
  for (const block of value.content) {
    if (block.type === "image" || block.type === "audio") opaque.add(block);
    if (block.type === "resource" && "blob" in block.resource) opaque.add(block.resource);
  }
  if (strict && opaque.size) return false;
  // Iterative traversal bounds local work and covers structured data, metadata,
  // embedded resource text and links. Binary transport data is counted but opaque.
  const pending: Array<{ value: unknown; depth: number; inspect: boolean }> = [{ value, depth: 0, inspect: true }];
  let size = 0;
  let nodes = 0;
  while (pending.length) {
    const item = pending.pop()!;
    if (item.depth > 64 || ++nodes > 100_000) return false;
    if (typeof item.value === "string") {
      size += Buffer.byteLength(item.value);
      if (size > 4 * 1024 * 1024) return false;
      if (item.inspect) {
        const verdict = guard.inspect(item.value);
        if (!verdict.safe || (strict && verdict.threatLevel === "medium")) return false;
      }
    } else if (item.value !== null && typeof item.value === "object") {
      const depth = item.depth + 1;
      const entries = Object.entries(item.value);
      if (entries.length + nodes + pending.length > 100_000) return false;
      for (const [key, child] of entries) {
        pending.push({ value: key, depth, inspect: !Array.isArray(item.value) });
        const inspect = !(opaque.has(item.value) && (key === "data" || key === "blob"));
        pending.push({ value: child, depth, inspect });
      }
    }
  }
  return true;
}
