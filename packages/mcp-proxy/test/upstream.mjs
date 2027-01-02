import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export const tool = { name: "echo", description: "Fixture echo", inputSchema: { type: "object" } };
export const blockedTool = { name: "hidden", inputSchema: { type: "object" } };

export function upstream(toolCatalog = () => tool, onCall = () => {}) {
  const server = new Server({ name: "fixture", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [toolCatalog(), blockedTool] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    onCall(params);
    await new Promise(resolve => setTimeout(resolve, Number(params.arguments?.delay ?? 0)));
    return { content: [{ type: "text", text: String(params.arguments?.value ?? "") }] };
  });
  return server;
}
