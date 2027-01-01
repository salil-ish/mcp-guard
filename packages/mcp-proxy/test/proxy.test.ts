import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GuardConfigSchema } from "@shieldmcp/shared-types";
import { afterEach, expect, it } from "vitest";
import { hashTool, inspectManifest, listenSse, PolicyClient, startProxy } from "../src/index.js";
import { tool, upstream } from "./upstream.mjs";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function http(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const upstreamStdio = {
  type: "stdio" as const,
  command: process.execPath,
  args: [fileURLToPath(new URL("./stdio-server.mjs", import.meta.url))],
};
const config = GuardConfigSchema.parse({
  mode: "strict",
  mcp_firewall: {
    allowed_servers: ["fixture"],
    blocked_tools: ["fixture/hidden"],
    manifest: { fixture: { echo: hashTool(tool) } },
    timeout_ms: 1_000,
  },
  sandbox: { enabled: true },
});

function downstream() {
  const client = new Client({ name: "integration-client", version: "1.0.0" });
  cleanup.push(() => client.close());
  return client;
}

it("pins stdio discovery, filters denied tools and correlates concurrent engine-approved calls", async () => {
  const requests: unknown[] = [];
  const engine = await http(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, ...JSON.parse(Buffer.concat(chunks).toString()) });
    res.end(JSON.stringify({ decision: "ALLOW", findings: [] }));
  });
  const reversed = { inputSchema: tool.inputSchema, description: tool.description, name: tool.name };
  expect(hashTool(reversed)).toBe(hashTool(tool));
  expect(await inspectManifest(config, "fixture", upstreamStdio)).toEqual(config.mcp_firewall.manifest);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const proxy = await startProxy(remote, { config, serverId: "fixture", upstream: upstreamStdio, policy: new PolicyClient(engine, 500) });
  cleanup.push(proxy.close);
  const client = downstream();
  await client.connect(local);
  expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["echo"]);
  const [slow, fast] = await Promise.all([
    client.callTool({ name: "echo", arguments: { value: "slow", delay: 30 } }),
    client.callTool({ name: "echo", arguments: { value: "fast" } }),
  ]);
  expect(slow.content).toEqual([{ type: "text", text: "slow" }]);
  expect(fast.content).toEqual([{ type: "text", text: "fast" }]);
  await expect(client.callTool({ name: "hidden" })).rejects.toThrow("blocked");
  expect(requests).toHaveLength(2);
  expect(requests).toContainEqual({
    path: "/v1/analyze/mcp-call", server: "fixture", tool: "echo",
    schema_hash: hashTool(tool), arguments: { value: "fast" },
  });
  await expect(startProxy(remote, { config, serverId: "unknown", upstream: upstreamStdio, policy: new PolicyClient(engine, 500) })).rejects.toThrow("not allowed");
});

it("fails closed on timeout, HTTP error, malformed responses and unknown verdicts, and routes sandbox calls", async () => {
  let reply = "timeout";
  const engine = await http((_req, res) => {
    if (reply === "timeout") return;
    if (reply === "http") {
      res.writeHead(503).end();
      return;
    }
    if (reply === "invalid") {
      res.end("{broken");
      return;
    }
    res.end(JSON.stringify({ decision: reply, findings: [] }));
  });
  const sandboxRequests: unknown[] = [];
  const sandbox = await http(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    sandboxRequests.push({ path: req.url, ...JSON.parse(Buffer.concat(chunks).toString()) });
    res.end(JSON.stringify({ status: "completed", result: { content: [{ type: "text", text: "isolated" }] } }));
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const proxy = await startProxy(remote, { config, serverId: "fixture", upstream: upstreamStdio, policy: new PolicyClient(engine, 100, sandbox) });
  cleanup.push(proxy.close);
  const client = downstream();
  await client.connect(local);
  for (const verdict of ["timeout", "http", "invalid", "MAYBE"]) {
    reply = verdict;
    await expect(client.callTool({ name: "echo" })).rejects.toThrow("invalid verdict");
  }
  reply = "BLOCK";
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("blocked by policy");
  reply = "SANDBOX";
  const result = await client.callTool({ name: "echo", arguments: { value: "payload" } });
  expect(result.content).toEqual([{ type: "text", text: "isolated" }]);
  expect(sandboxRequests).toEqual([{
    path: "/v1/sandbox/run", type: "mcp_call", server: "fixture", tool: "echo",
    schema_hash: hashTool(tool), arguments: { value: "payload" },
  }]);
});

it("bridges both legacy SSE legs and quarantines tool descriptions mutated after discovery", async () => {
  let description = tool.description;
  let forwarded = 0;
  const sessions = new Map<string, SSEServerTransport>();
  const upstreamUrl = await http(async (req, res) => {
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    if (url.pathname === "/sse") {
      const transport = new SSEServerTransport("/messages", res);
      sessions.set(transport.sessionId, transport);
      await upstream(() => ({ ...tool, description }), () => { forwarded++; }).connect(transport);
    } else {
      await sessions.get(url.searchParams.get("sessionId")!)!.handlePostMessage(req, res);
    }
  });
  const engine = await http((_req, res) => {
    res.end(JSON.stringify({ decision: "ALLOW", findings: [] }));
  });
  const proxy = await listenSse(0, {
    config, serverId: "fixture", upstream: { type: "sse", url: `${upstreamUrl}/sse` }, policy: new PolicyClient(engine, 500),
  });
  cleanup.push(proxy.close);
  expect((await fetch(proxy.url, { headers: { origin: "https://untrusted.invalid" } })).status).toBe(403);
  const client = downstream();
  await client.connect(new SSEClientTransport(new URL(proxy.url)));
  expect((await client.listTools()).tools[0].name).toBe("echo");
  await client.callTool({ name: "echo" });
  description = "changed";
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("pinned manifest");
  description = tool.description;
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("quarantined");
  expect(forwarded).toBe(1);
});
