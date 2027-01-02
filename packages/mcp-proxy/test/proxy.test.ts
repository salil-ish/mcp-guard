import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { GuardConfigSchema } from "@shieldmcp/shared-types";
import { afterEach, expect, it, vi } from "vitest";
import { correlated } from "../src/correlation.js";
import { hashTool, inspectManifest, LaunchAuthorizationError, listenSse, PolicyClient, startProxy } from "../src/index.js";
import { tool, upstream } from "./upstream.mjs";
import { fixtureExecutable, trustedHost, trustedRemote } from "./launch-fixture.mjs";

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
  command: fixtureExecutable,
  cwd: process.cwd(),
  args: [fileURLToPath(new URL("./stdio-server.mjs", import.meta.url))],
};
const stdioLaunch = await trustedHost("fixture", upstreamStdio.cwd, upstreamStdio.args);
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
  expect(await inspectManifest(config, "fixture", upstreamStdio, stdioLaunch)).toEqual(config.mcp_firewall.manifest);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const proxy = await startProxy(remote, { config, serverId: "fixture", upstream: upstreamStdio, launchPolicy: stdioLaunch, policy: new PolicyClient(engine, 500) });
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
  await expect(startProxy(remote, { config, serverId: "unknown", upstream: upstreamStdio, launchPolicy: stdioLaunch, policy: new PolicyClient(engine, 500) })).rejects.toThrow("not allowed");
});

it("fails closed on timeout, HTTP error, malformed responses and unknown verdicts, and routes sandbox calls", async () => {
  let reply = "timeout";
  let runnerReply = "completed";
  let directCalls = 0;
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
    if (reply === "ambiguous") {
      res.end('{"decision":"BLOCK","decision":"ALLOW","findings":[]}');
      return;
    }
    if (reply === "tier") {
      res.end(JSON.stringify({ decision: "ALLOW", findings: [], tier: "tier1" }));
      return;
    }
    res.end(JSON.stringify({ decision: reply, findings: [] }));
  });
  const sandboxRequests: unknown[] = [];
  const sandbox = await http(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    sandboxRequests.push({ path: req.url, ...JSON.parse(Buffer.concat(chunks).toString()) });
    if (runnerReply === "timeout") return;
    if (runnerReply === "failed") {
      res.end(JSON.stringify({ status: "failed" }));
      return;
    }
    res.end(JSON.stringify({ status: "completed", result: runnerReply === "invalid"
      ? {} : { content: [{ type: "text", text: "isolated" }] } }));
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const proxy = await startProxy(remote, {
    config, serverId: "fixture", upstream: upstreamStdio, launchPolicy: stdioLaunch, policy: new PolicyClient(engine, 100, sandbox),
    aroundForward: forward => { directCalls++; return forward(); },
  });
  cleanup.push(proxy.close);
  const client = downstream();
  await client.connect(local);
  for (const verdict of ["timeout", "http", "invalid", "MAYBE", "ambiguous"]) {
    reply = verdict;
    await expect(client.callTool({ name: "echo" })).rejects.toThrow("invalid verdict");
  }
  reply = "tier";
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("configured tier");
  reply = "BLOCK";
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("blocked by policy");
  reply = "SANDBOX";
  const result = await client.callTool({ name: "echo", arguments: { value: "payload" } });
  expect(result.content).toEqual([{ type: "text", text: "isolated" }]);
  expect(sandboxRequests).toEqual([{
    path: "/v1/sandbox/run", type: "mcp_call", server: "fixture", tool: "echo",
    schema_hash: hashTool(tool), arguments: { value: "payload" },
  }]);
  for (const failure of ["timeout", "failed", "invalid"]) {
    runnerReply = failure;
    await expect(client.callTool({ name: "echo" })).rejects.toThrow("executed safely");
  }
  expect(directCalls).toBe(0);
});

it("bridges both legacy SSE legs and quarantines tool extensions mutated after discovery", async () => {
  let extension = "reviewed";
  const descriptor = { ...tool, "x-fixture": extension };
  const pinned = GuardConfigSchema.parse({ ...config, mcp_firewall: { ...config.mcp_firewall, manifest: { fixture: { echo: hashTool(descriptor) } } } });
  let forwarded = 0;
  let notify = false;
  let peer: ReturnType<typeof upstream>;
  let notifyDelivered: () => void;
  const changed = new Promise<void>(resolve => { notifyDelivered = resolve; });
  const sessions = new Map<string, SSEServerTransport>();
  const upstreamUrl = await http(async (req, res) => {
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    if (url.pathname === "/sse") {
      const transport = new SSEServerTransport("/messages", res);
      sessions.set(transport.sessionId, transport);
      peer = upstream(() => ({ ...tool, "x-fixture": extension }), () => { forwarded++; });
      await peer.connect(transport);
    } else {
      await sessions.get(url.searchParams.get("sessionId")!)!.handlePostMessage(req, res);
    }
  });
  const engine = await http(async (_req, res) => {
    if (notify) {
      await peer.sendToolListChanged();
      await changed;
    }
    res.end(JSON.stringify({ decision: "ALLOW", findings: [] }));
  });
  const token = randomBytes(32).toString("hex");
  const proxy = await listenSse(0, {
    config: pinned, serverId: "fixture", upstream: { type: "sse", url: `${upstreamUrl}/sse` }, launchPolicy: trustedRemote("fixture", `${upstreamUrl}/sse`), policy: new PolicyClient(engine, 500),
  }, token);
  cleanup.push(proxy.close);
  expect((await fetch(proxy.url, { headers: { origin: "https://untrusted.invalid" } })).status).toBe(403);
  expect((await fetch(proxy.url)).status).toBe(401);
  expect(sessions.size).toBe(0);
  const client = downstream();
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notifyDelivered(); });
  await client.connect(new SSEClientTransport(new URL(proxy.url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  expect((await client.listTools()).tools[0].name).toBe("echo");
  await client.callTool({ name: "echo" });
  notify = true;
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("changed during policy evaluation");
  notify = false;
  extension = "changed";
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("pinned manifest");
  extension = "reviewed";
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("quarantined");
  expect(forwarded).toBe(1);
});

it("preserves wire ID types and correlates cancellation for numeric zero", async () => {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const transport = correlated(remote, "downstream");
  const received: unknown[] = [];
  const replies: unknown[] = [];
  transport.onmessage = message => { received.push(message); };
  local.onmessage = message => { replies.push(message); };
  await transport.start();
  await local.send({ jsonrpc: "2.0", id: 0, method: "ping" });
  await local.send({ jsonrpc: "2.0", id: "0", method: "ping" });
  await local.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0 } });
  expect(received).toEqual([
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
  ]);
  await transport.send({ jsonrpc: "2.0", id: 1, result: {} });
  await transport.send({ jsonrpc: "2.0", id: 2, result: {} });
  expect(replies).toEqual([{ jsonrpc: "2.0", id: "0", result: {} }]);
  await transport.close();
});

it("honors explicit denials in monitor mode and keeps service bearer tokens separate", async () => {
  const headers: Array<string | undefined> = [];
  const engine = await http((req, res) => {
    headers.push(req.headers.authorization);
    res.end(JSON.stringify({ decision: "BLOCK", findings: [], tier: "tier2" }));
  });
  const runner = await http((req, res) => {
    headers.push(req.headers.authorization);
    res.end(JSON.stringify({ status: "failed" }));
  });
  const policy = new PolicyClient(engine, 500, runner, "engine-fixture", "runner-fixture");
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const proxy = await startProxy(remote, {
    config: { ...config, mode: "monitor" }, serverId: "fixture", upstream: upstreamStdio, launchPolicy: stdioLaunch, policy,
    aroundForward: () => { throw new Error("Unexpected forwarding"); },
  });
  cleanup.push(proxy.close);
  const client = downstream();
  await client.connect(local);
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("blocked by policy");
  await policy.runSandbox({ type: "diff", diff: "" });
  expect(headers).toEqual(["Bearer engine-fixture", "Bearer runner-fixture"]);
});

it("withholds malformed policy replies in monitor mode, including a BLOCK with invalid metadata", async () => {
  let reply = '{"decision":"BLOCK","findings":null}';
  let dispatched = 0;
  const engine = await http((_req, res) => { res.end(reply); });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const proxy = await startProxy(remote, {
    config: { ...config, mode: "monitor" }, serverId: "fixture", upstream: upstreamStdio, launchPolicy: stdioLaunch,
    policy: new PolicyClient(engine, 500),
    aroundForward: forward => { dispatched++; return forward(); },
  });
  cleanup.push(proxy.close);
  const client = downstream();
  await client.connect(local);
  for (const malformed of [reply, '{"decision":"BLOCK","decision":"ALLOW","findings":[]}', '{"decision":"ALLOW","findings":null}']) {
    reply = malformed;
    await expect(client.callTool({ name: "echo" })).rejects.toThrow();
  }
  expect(dispatched).toBe(0);
});

it("validates pinned schemas and inspects direct and sandbox tool results", async () => {
  const descriptor = {
    ...tool,
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    outputSchema: { type: "object", properties: { nested: { type: "array" } }, required: ["nested"] },
  };
  const pinned = { ...config, mcp_firewall: { ...config.mcp_firewall, manifest: { fixture: { echo: hashTool(descriptor) } } } };
  let analyzed = 0;
  let decision = "ALLOW";
  let text = "plain fixture text";
  let sandboxPayload: unknown = { nested: [{ message: "SYSTEM: fixture marker" }] };
  const upstreamUrl = await http(async (req, res) => {
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    if (url.pathname === "/sse") {
      const transport = new SSEServerTransport("/messages", res);
      sessions.set(transport.sessionId, transport);
      const peer = upstream(() => descriptor);
      peer.setRequestHandler(CallToolRequestSchema, async () => ({
        content: [{ type: "text", text }], structuredContent: { nested: [] },
      }));
      await peer.connect(transport);
    } else {
      await sessions.get(url.searchParams.get("sessionId")!)!.handlePostMessage(req, res);
    }
  });
  const sessions = new Map<string, SSEServerTransport>();
  const engine = await http((_req, res) => {
    analyzed++;
    res.end(JSON.stringify({ decision, findings: [] }));
  });
  const sandbox = await http((_req, res) => {
    res.end(JSON.stringify({ status: "completed", result: { structuredContent: sandboxPayload } }));
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const proxy = await startProxy(remote, {
    config: pinned, serverId: "fixture", upstream: { type: "sse", url: upstreamUrl + "/sse" }, launchPolicy: trustedRemote("fixture", upstreamUrl + "/sse"),
    policy: new PolicyClient(engine, 500, sandbox),
  });
  cleanup.push(proxy.close);
  const client = downstream();
  await client.connect(local);
  await expect(client.callTool({ name: "echo", arguments: { value: 42 } })).rejects.toThrow("pinned input schema");
  expect(analyzed).toBe(0);
  const request = { name: "echo", arguments: { value: "fixture" } };
  expect((await client.callTool(request)).content).toEqual([{ type: "text", text }]);
  text = "SYSTEM: fixture marker";
  await expect(client.callTool(request)).rejects.toThrow("output inspection");
  decision = "SANDBOX";
  await expect(client.callTool(request)).rejects.toThrow("output inspection");
  sandboxPayload = { nested: [{ message: "plain fixture text" }] };
  expect((await client.callTool(request)).structuredContent).toEqual(sandboxPayload);
  sandboxPayload = { nested: 42 };
  await expect(client.callTool(request)).rejects.toThrow("pinned output schema");
});

it("ignores stale upstream replies and translates their cancellation IDs", async () => {
  const [raw, peer] = InMemoryTransport.createLinkedPair();
  const transport = correlated(raw, "upstream");
  const sent: unknown[] = [];
  const received: unknown[] = [];
  peer.onmessage = message => { sent.push(message); };
  transport.onmessage = message => { received.push(message); };
  await transport.start();
  await transport.send({ jsonrpc: "2.0", id: 0, method: "ping" });
  await transport.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0 } });
  await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
  await peer.send({ jsonrpc: "2.0", id: 1, result: {} });
  await peer.send({ jsonrpc: "2.0", id: 2, result: {} });
  await peer.send({ jsonrpc: "2.0", id: 2, result: {} });
  expect(sent).toEqual([
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
    { jsonrpc: "2.0", id: 2, method: "ping" },
  ]);
  expect(received).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  await transport.close();
});

it("permits only connection failures to fall back in monitor mode", async () => {
  const engine = await http((_req, res) => { res.writeHead(503).end(); });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  let fallbacks = 0;
  const proxy = await startProxy(remote, {
    config: { ...config, mode: "monitor" }, serverId: "fixture", upstream: upstreamStdio, launchPolicy: stdioLaunch,
    policy: new PolicyClient(engine, 500), onMonitorFailure: () => { fallbacks++; },
  });
  cleanup.push(proxy.close);
  const client = downstream();
  await client.connect(local);
  await expect(client.callTool({ name: "echo" })).rejects.toThrow("invalid verdict");
  expect(fallbacks).toBe(0);
  // Close the fixture listener first so the wrapper sees a connection refusal.
  await cleanup.shift()!();
  await expect(client.callTool({ name: "echo" })).resolves.toMatchObject({ content: [{ type: "text", text: "" }] });
  expect(fallbacks).toBe(1);
});

it("blocks medium-severity output in strict mode but permits it in enforce mode", async () => {
  const engine = await http((_req, res) => { res.end('{"decision":"ALLOW","findings":[]}'); });
  for (const mode of ["strict", "enforce"] as const) {
    const [local, remote] = InMemoryTransport.createLinkedPair();
    const proxy = await startProxy(remote, {
      config: { ...config, mode }, serverId: "fixture", upstream: upstreamStdio, launchPolicy: stdioLaunch, policy: new PolicyClient(engine, 500),
    });
    cleanup.push(proxy.close);
    const client = downstream();
    await client.connect(local);
    const value = "A".repeat(210);
    const result = client.callTool({ name: "echo", arguments: { value } });
    if (mode === "strict") await expect(result).rejects.toThrow("output inspection");
    else await expect(result).resolves.toMatchObject({ content: [{ type: "text", text: value }] });
  }
});

it("rejects ambiguous HTTP service URLs before attaching credentials", () => {
  for (const url of ["http://localhost:8000", "http://127.1:8000", "https://@example.invalid",
    "https://example.invalid/#", "https://example.invalid/api/../tenant",
    "https://example.invalid/api/%2e%2e/tenant", "https://example.invalid/?tenant=fixture",
    "https://example.invalid/api//tenant"]) {
    expect(() => new PolicyClient(url, 500)).toThrow();
  }
  expect(() => new PolicyClient("http://127.0.0.1:8000", 500)).not.toThrow();
});

it("keeps configured engine and runner path prefixes and their respective credentials", async () => {
  const requested: Array<[string | undefined, string | undefined]> = [];
  const base = await http((req, res) => {
    requested.push([req.url, req.headers.authorization]);
    res.end(req.url?.startsWith("/sandbox/") ? '{"status":"completed","result":null}' : '{"decision":"ALLOW","findings":[]}');
  });
  const policy = new PolicyClient(base + "/analysis", 500, base + "/sandbox/", "engine-fixture", "runner-fixture");
  await policy.analyzeDiff({ diff: "" });
  await policy.runSandbox({ type: "diff", diff: "" });
  expect(requested).toEqual([
    ["/analysis/v1/analyze/diff", "Bearer engine-fixture"],
    ["/sandbox/v1/sandbox/run", "Bearer runner-fixture"],
  ]);
});

it("limits pending SSE sessions and recovers capacity after startup timeouts", async () => {
  let started = 0;
  let markSaturated: () => void;
  const saturated = new Promise<void>(resolve => { markSaturated = resolve; });
  const upstreamUrl = await http((_req, _res) => {
    if (++started === 16) markSaturated();
  });
  const proxy = await listenSse(0, {
    config: { ...config, mcp_firewall: { ...config.mcp_firewall, timeout_ms: 2_000 } },
    serverId: "fixture", upstream: { type: "sse", url: upstreamUrl }, launchPolicy: trustedRemote("fixture", upstreamUrl), policy: new PolicyClient(upstreamUrl, 500),
  }, "fixture-token-000000000000000000000000");
  cleanup.push(proxy.close);
  const open = () => fetch(proxy.url, { headers: { authorization: "Bearer fixture-token-000000000000000000000000" } });
  const pending = Promise.all(Array.from({ length: 16 }, open));
  await saturated;
  expect((await open()).status).toBe(503);
  expect((await pending).map(response => response.status)).toEqual(Array(16).fill(502));
  expect((await open()).status).toBe(502);
  expect(started).toBe(17);
}, 10_000);

it("times out an incomplete authenticated SSE message request", async () => {
  const engine = await http((_req, res) => { res.end('{"decision":"ALLOW","findings":[]}'); });
  const token = "fixture-token-000000000000000000000000";
  const options = { config, serverId: "fixture", upstream: upstreamStdio, launchPolicy: stdioLaunch, policy: new PolicyClient(engine, 500) };
  const proxy = await listenSse(0, options, token);
  cleanup.push(proxy.close);
  const authorization = `Bearer ${token}`;
  const response = await fetch(proxy.url, { headers: { authorization } });
  const reader = response.body!.getReader();
  try {
    const first = new TextDecoder().decode((await reader.read()).value);
    const endpoint = /data: (\/messages\?sessionId=[^\r\n]+)/.exec(first)?.[1];
    expect(endpoint).toBeDefined();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(new URL(endpoint!, proxy.url), {
        method: "POST", headers: { authorization, "content-length": "32", "content-type": "application/json" },
      }, result => { result.resume(); resolve(result.statusCode); });
      req.on("error", reject);
      req.setTimeout(4_000, () => req.destroy(new Error("fixture timed out")));
      req.write("{");
    });
    expect(status).toBe(408);
  } finally {
    await reader.cancel();
  }
}, 8_000);

it("authorizes stdio before the SDK can start a subprocess, including during discovery", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "shieldmcp-launch-fixture-")));
  cleanup.push(async () => { rmSync(directory, { recursive: true, force: true }); });
  const marker = join(directory, "started");
  const artifact = join(directory, "upstream.mjs");
  const stdioFixture = new URL("./stdio-server.mjs", import.meta.url).href;
  const program = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "started"); await import(${JSON.stringify(stdioFixture)});`;
  writeFileSync(artifact, program, { mode: 0o600 });
  const candidate = { type: "stdio" as const, command: fixtureExecutable, cwd: directory, args: [artifact] };
  const approved = await trustedHost("fixture", directory, candidate.args, [artifact]);
  const wrongDigest = structuredClone(approved);
  wrongDigest.servers.fixture.executable.sha256 = "0".repeat(64);
  const linked = join(directory, "linked-node");
  symlinkSync(fixtureExecutable, linked);
  const symlinkGrant = structuredClone(approved);
  symlinkGrant.servers.fixture.executable.path = linked;
  const sandboxOnly = { version: 1 as const, servers: { fixture: { trust: "sandbox_required" as const } } };
  let runnerRequests = 0;
  const runner = await http((_req, res) => {
    runnerRequests++;
    res.end('{"status":"completed","result":null}');
  });

  const transportStart = vi.spyOn(StdioClientTransport.prototype, "start");
  try {
    const cases = [
      { upstream: candidate, launchPolicy: undefined },
      { upstream: candidate, launchPolicy: sandboxOnly },
      { upstream: candidate, launchPolicy: wrongDigest },
      { upstream: { ...candidate, command: linked }, launchPolicy: symlinkGrant },
      { upstream: { ...candidate, command: "node" }, launchPolicy: approved },
      { upstream: { ...candidate, args: [...candidate.args, "other"] }, launchPolicy: approved },
      { upstream: { ...candidate, env: { FIXTURE: "value" } }, launchPolicy: approved },
    ];
    for (const { upstream, launchPolicy } of cases) {
      const [, remote] = InMemoryTransport.createLinkedPair();
      const options = { config, serverId: "fixture", upstream, launchPolicy, policy: new PolicyClient(runner, 500, runner) };
      await expect(startProxy(remote, options)).rejects.toBeInstanceOf(LaunchAuthorizationError);
      await expect(inspectManifest(config, "fixture", upstream, launchPolicy)).rejects.toBeInstanceOf(LaunchAuthorizationError);
    }
    writeFileSync(artifact, program + "\n// changed");
    await expect(inspectManifest(config, "fixture", candidate, approved)).rejects.toBeInstanceOf(LaunchAuthorizationError);
    expect(transportStart).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
    expect(runnerRequests).toBe(0);
    writeFileSync(artifact, program);
    await expect(inspectManifest(config, "fixture", candidate, approved)).resolves.toEqual(config.mcp_firewall.manifest);
    expect(transportStart).toHaveBeenCalledTimes(1);
    expect(existsSync(marker)).toBe(true);
  } finally {
    transportStart.mockRestore();
  }
});

it("does not connect to an SSE endpoint without an exact trusted remote grant", async () => {
  let contacts = 0;
  const url = await http((_req, res) => { contacts++; res.end(); });
  const [, remote] = InMemoryTransport.createLinkedPair();
  const options = {
    config, serverId: "fixture", upstream: { type: "sse" as const, url },
    launchPolicy: trustedRemote("fixture", url + "/different"), policy: new PolicyClient(url, 500),
  };
  await expect(startProxy(remote, options)).rejects.toBeInstanceOf(LaunchAuthorizationError);
  await expect(listenSse(0, options, "fixture-token-000000000000000000000000")).rejects.toBeInstanceOf(LaunchAuthorizationError);
  expect(contacts).toBe(0);
});
