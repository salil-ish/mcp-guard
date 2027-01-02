import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ListToolsResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().filter(key => object[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
  }
  const primitive = JSON.stringify(value);
  if (primitive === undefined) throw new Error("Invalid schema value");
  return primitive;
}

export function hashTool(tool: Tool): string {
  return createHash("sha256").update(canonical(tool)).digest("hex");
}

// Validate the SDK shape without using its projected result. Projection strips
// tool extension fields before pinning and can hide a descriptor change.
const catalogPage = z.custom<{ tools: Tool[]; nextCursor?: string }>(value =>
  z.json().safeParse(value).success && ListToolsResultSchema.safeParse(value).success);

export async function discoverTools(client: Client, timeout: number, signal?: AbortSignal): Promise<Map<string, Tool>> {
  const tools = new Map<string, Tool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  const deadline = AbortSignal.timeout(timeout);
  const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  do {
    const page = await client.request({ method: "tools/list", params: cursor === undefined ? undefined : { cursor } },
      catalogPage, { signal: operation, timeout });
    for (const tool of page.tools) {
      if (!tool.name || tools.has(tool.name) || tools.size >= 1_000) throw new Error("Invalid tool catalog");
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (cursors.has(cursor) || cursors.size >= 100) throw new Error("Invalid tool pagination");
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  return tools;
}
