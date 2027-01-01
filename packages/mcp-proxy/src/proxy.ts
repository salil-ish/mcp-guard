import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema, CallToolResultSchema, ErrorCode, ListToolsRequestSchema,
  McpError, ToolListChangedNotificationSchema, type CallToolResult, type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { McpCallRequestSchema, type GuardConfig, type McpCallRequest } from "@shieldmcp/shared-types";
import { discoverTools, hashTool } from "./catalog.js";
import { PolicyClient, serviceUrl } from "./http.js";

export { hashTool } from "./catalog.js";
export { PolicyClient } from "./http.js";

export type Upstream =
  | ({ type: "stdio" } & Omit<StdioServerParameters, "stderr">)
  | { type: "sse"; url: string; headers?: Record<string, string> };

export interface ProxyOptions {
  serverId: string;
  config: GuardConfig;
  upstream: Upstream;
  policy: PolicyClient;
  aroundForward?: (forward: () => Promise<CallToolResult>, signal: AbortSignal) => Promise<CallToolResult>;
  onMonitorFailure?: () => void;
}

function error(message: string): McpError {
  return new McpError(ErrorCode.InternalError, message);
}

function requireServer(config: GuardConfig, server: string): void {
  if (!config.mcp_firewall.allowed_servers.includes(server)) throw new Error("MCP server is not allowed");
}

function blocked(config: GuardConfig, server: string, tool: string): boolean {
  const list = config.mcp_firewall.blocked_tools;
  return list.includes(tool) || list.includes(`${server}/${tool}`);
}

async function connect(upstream: Upstream, timeout: number, client: Client): Promise<void> {
  if (upstream.type === "stdio" && process.platform === "win32") {
    // cross-spawn may dispatch script shims through cmd.exe even with shell: false.
    if (!isAbsolute(upstream.command) || !/\.exe$/i.test(upstream.command)
        || !(await stat(upstream.command).catch(() => undefined))?.isFile()) {
      throw new Error("Windows stdio requires an absolute executable path");
    }
  }
  const transport = upstream.type === "stdio"
    ? new StdioClientTransport({ ...upstream, stderr: "ignore" })
    : new SSEClientTransport(serviceUrl(upstream.url), {
      requestInit: { headers: upstream.headers, redirect: "error" },
      fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
    });
  // A stalled SSE handshake can precede the SDK's initialize request.
  const signal = AbortSignal.timeout(timeout);
  let abort: () => void = () => {};
  try {
    await Promise.race([
      client.connect(transport, { timeout, signal }),
      new Promise<never>((_, reject) => {
        abort = () => reject(new Error("MCP connection timed out"));
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } catch {
    await transport.close().catch(() => {});
    throw new Error("MCP upstream connection failed");
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function inspectManifest(config: GuardConfig, serverId: string, upstream: Upstream): Promise<Record<string, Record<string, string>>> {
  requireServer(config, serverId);
  const timeout = config.mcp_firewall.timeout_ms;
  const client = new Client({ name: "shieldmcp-manifest", version: "0.1.0" });
  try {
    await connect(upstream, timeout, client);
    const tools = await discoverTools(client, timeout);
    return {
      [serverId]: Object.fromEntries([...tools]
        .filter(([name]) => !blocked(config, serverId, name))
        .map(([name, tool]) => [name, hashTool(tool)])),
    };
  } catch {
    throw new Error("MCP manifest discovery failed");
  } finally {
    await client.close().catch(() => {});
  }
}

export async function startProxy(downstream: Transport, options: ProxyOptions) {
  const { serverId, config, upstream, policy, aroundForward } = options;
  requireServer(config, serverId);
  const timeout = config.mcp_firewall.timeout_ms;
  const manifest = config.mcp_firewall.manifest;
  const pins = Object.hasOwn(manifest, serverId) ? manifest[serverId] : {};
  const client = new Client({ name: "shieldmcp", version: "0.1.0" });
  const server = new Server({ name: "shieldmcp", version: "0.1.0" }, {
    capabilities: { tools: { listChanged: true } },
  });
  let generation = 0;
  let quarantined = false;
  let finish: () => void = () => {};
  const closed = new Promise<void>(resolve => { finish = resolve; });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= Promise.resolve().then(async () => {
    await Promise.allSettled([server.close(), client.close()]);
    finish();
  });
  server.onclose = () => { void close(); };
  client.onclose = () => { void close(); };

  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    generation++;
    void server.sendToolListChanged().catch(() => {});
  });

  async function verifiedTools(signal: AbortSignal): Promise<Map<string, Tool>> {
    if (quarantined) throw error("MCP server quarantined after catalog change");
    const started = generation;
    let tools: Map<string, Tool>;
    try {
      tools = await discoverTools(client, timeout, signal);
    } catch {
      throw error("MCP tool discovery failed");
    }
    if (quarantined || generation !== started) throw error("MCP catalog changed during discovery");
    for (const [name, tool] of tools) {
      if (blocked(config, serverId, name)) {
        tools.delete(name);
      } else if (!Object.hasOwn(pins, name) || hashTool(tool) !== pins[name]) {
        quarantined = true;
      }
    }
    for (const name of Object.keys(pins)) {
      if (!blocked(config, serverId, name) && !tools.has(name)) quarantined = true;
    }
    if (quarantined) throw error("MCP tool catalog differs from the pinned manifest");
    return tools;
  }

  async function requestFor(name: string, args: unknown, signal: AbortSignal): Promise<McpCallRequest> {
    const tool = (await verifiedTools(signal)).get(name);
    if (!tool) throw error("MCP tool blocked");
    const parsed = McpCallRequestSchema.safeParse({ server: serverId, tool: name, schema_hash: hashTool(tool), arguments: args });
    if (!parsed.success) throw error("Invalid MCP tool arguments");
    return parsed.data;
  }

  server.setRequestHandler(ListToolsRequestSchema, async (_request, { signal }) => ({
    tools: [...(await verifiedTools(signal)).values()],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    if (blocked(config, serverId, params.name)) throw error("MCP tool blocked");
    if (params.task !== undefined) throw error("MCP tasks are unsupported");
    const request = await requestFor(params.name, params.arguments ?? {}, signal);
    let decision;
    try {
      decision = (await policy.analyzeMcpCall(request, signal)).decision;
    } catch {
      if (config.mode !== "monitor" || signal.aborted) throw error("Security engine unavailable or returned an invalid verdict");
      options.onMonitorFailure?.();
      decision = "ALLOW";
    }
    if (decision === "BLOCK") throw error("MCP call blocked by policy");
    try {
      if (decision === "SANDBOX") {
        if (!config.sandbox.enabled) throw error("Sandbox disabled");
        await requestFor(params.name, request.arguments, signal);
        const response = await policy.runSandbox({ type: "mcp_call", ...request }, signal);
        if (response.status !== "completed") throw error("Sandbox run failed");
        return CallToolResultSchema.parse(response.result);
      }
      const forward = async () => {
        const current = generation;
        await requestFor(params.name, request.arguments, signal);
        if (generation !== current || signal.aborted) throw error("MCP catalog changed before forwarding");
        return client.request({ method: "tools/call", params: { name: request.tool, arguments: request.arguments } }, CallToolResultSchema, { signal, timeout });
      };
      return await (aroundForward ? aroundForward(forward, signal) : forward());
    } catch {
      throw error("MCP call could not be executed safely");
    }
  });

  try {
    await connect(upstream, timeout, client);
    await server.connect(downstream);
  } catch {
    await close();
    throw new Error("ShieldMCP could not start the proxy");
  }
  return { close, closed };
}
