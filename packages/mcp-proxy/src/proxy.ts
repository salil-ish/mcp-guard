import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema, CallToolResultSchema, ContentBlockSchema, ErrorCode, ListToolsRequestSchema,
  McpError, ToolListChangedNotificationSchema, type CallToolResult, type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { AnalysisResponseSchema, exceedsTier, GuardConfigSchema, McpCallRequestSchema, SandboxResponseSchema, type GuardConfig } from "@shieldmcp/shared-types";
import { z } from "zod";
import { correlated, rejectedToolCall } from "./correlation.js";
import { discoverTools, hashTool } from "./catalog.js";
import { isBlock, PolicyClient, PolicyUnavailable, serviceUrl } from "./http.js";
import { compileSchema, outputAllowed } from "./inspection.js";
import { authorizeUpstream, LaunchAuthorizationError, verifyHostLaunch, type LaunchPolicy, type Upstream } from "./launch.js";

const toolResult = CallToolResultSchema.extend({ content: z.array(ContentBlockSchema).optional() })
  .refine(result => result.content !== undefined || result.structuredContent !== undefined)
  .transform(result => ({ ...result, content: result.content ?? [] }));
const maxMessage = 4 * 1024 * 1024;

function boundedEventStream(response: Response): Response {
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) return response;
  let eventBytes = 0;
  let dataOnLine = false;
  let precedingCr = false;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      for (const byte of chunk) {
        if (byte === 10 && precedingCr) {
          precedingCr = false;
          continue;
        }
        precedingCr = byte === 13;
        if (++eventBytes > maxMessage) throw new Error("MCP event exceeds size limit");
        if (byte === 10 || precedingCr) {
          if (!dataOnLine) eventBytes = 0;
          dataOnLine = false;
        } else {
          dataOnLine = true;
        }
      }
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export { hashTool } from "./catalog.js";
export { PolicyClient, PolicyUnavailable } from "./http.js";
export { authorizeEnvironmentFile, LaunchAuthorizationError, parseLaunchPolicy, type LaunchPolicy, type Upstream } from "./launch.js";
export class UnknownMcpOutcome extends Error {}

export interface ProxyOptions {
  serverId: string;
  config: GuardConfig;
  upstream: Upstream;
  launchPolicy?: LaunchPolicy;
  policy: PolicyClient;
  aroundForward?: (forward: () => Promise<CallToolResult>, signal: AbortSignal) => Promise<CallToolResult>;
  onMonitorFailure?: () => void;
}

class ProxyError extends McpError {}

function error(message: string): ProxyError {
  return new ProxyError(ErrorCode.InternalError, message);
}

function requireServer(config: GuardConfig, server: string): void {
  if (!config.mcp_firewall.allowed_servers.includes(server)) throw new Error("MCP server is not allowed");
}

function blocked(config: GuardConfig, server: string, tool: string): boolean {
  const list = config.mcp_firewall.blocked_tools;
  return list.includes(tool) || list.includes(`${server}/${tool}`);
}

async function connect(authorized: ReturnType<typeof authorizeUpstream>, timeout: number, client: Client, lifecycle?: AbortSignal, onToolSend?: (params: object) => void): Promise<void> {
  lifecycle?.throwIfAborted();
  const { upstream, grant } = authorized;
  if (grant) await verifyHostLaunch(grant, lifecycle);
  const url = upstream.type === "sse" ? serviceUrl(upstream.url) : undefined;
  const raw = upstream.type === "stdio"
    ? new StdioClientTransport({ ...upstream, stderr: "ignore", maxBufferSize: Math.min(upstream.maxBufferSize ?? maxMessage, maxMessage) })
    : new SSEClientTransport(url!, {
      requestInit: { headers: upstream.headers, redirect: "error" },
      fetch: (input, init) => {
        const target = serviceUrl(input instanceof Request ? input.url : String(input));
        if (target.origin !== url!.origin) throw new Error("MCP endpoint changed origin");
        return fetch(input, { ...init, redirect: "error" }).then(boundedEventStream);
      },
    });
  lifecycle?.throwIfAborted();
  const transport = correlated(raw, "upstream", onToolSend);
  // A stalled SSE handshake can precede the SDK's initialize request.
  const deadline = AbortSignal.timeout(timeout);
  const signal = lifecycle ? AbortSignal.any([lifecycle, deadline]) : deadline;
  let abort: () => void = () => {};
  try {
    await Promise.race([
      client.connect(transport, { timeout, signal }),
      new Promise<never>((_, reject) => {
        abort = () => reject(new Error("MCP connection timed out"));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } catch {
    await transport.close().catch(() => {});
    throw new Error("MCP upstream connection failed");
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function inspectManifest(config: GuardConfig, serverId: string, upstream: Upstream, launchPolicy?: LaunchPolicy): Promise<Record<string, Record<string, string>>> {
  requireServer(config, serverId);
  const authorized = authorizeUpstream(serverId, upstream, launchPolicy);
  const timeout = config.mcp_firewall.timeout_ms;
  const client = new Client({ name: "shieldmcp-manifest", version: "0.1.0" });
  try {
    await connect(authorized, timeout, client);
    const tools = await discoverTools(client, timeout);
    return {
      [serverId]: Object.fromEntries([...tools]
        .filter(([name]) => !blocked(config, serverId, name))
        .map(([name, tool]) => [name, hashTool(tool)])),
    };
  } catch (cause) {
    if (cause instanceof LaunchAuthorizationError) throw cause;
    throw new Error("MCP manifest discovery failed");
  } finally {
    await client.close().catch(() => {});
  }
}

export async function startProxy(downstream: Transport, options: ProxyOptions, lifecycle?: AbortSignal) {
  const { serverId, upstream, policy, aroundForward } = options;
  const config = GuardConfigSchema.parse(options.config);
  requireServer(config, serverId);
  const authorized = authorizeUpstream(serverId, upstream, options.launchPolicy);
  const timeout = config.mcp_firewall.timeout_ms;
  const manifest = config.mcp_firewall.manifest;
  const pins = Object.hasOwn(manifest, serverId) ? manifest[serverId] : {};
  const client = new Client({ name: "shieldmcp", version: "0.1.0" });
  const server = new Server({ name: "shieldmcp", version: "0.1.0" }, {
    capabilities: { tools: { listChanged: true } },
  });
  let generation = 0;
  let quarantined = false;
  const attempted = new WeakSet<object>();
  const validators = new Map<string, { input: ReturnType<typeof compileSchema>; output?: ReturnType<typeof compileSchema> }>();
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

  async function requestFor(name: string, args: unknown, signal: AbortSignal) {
    const tool = (await verifiedTools(signal)).get(name);
    if (!tool) throw error("MCP tool blocked");
    const digest = pins[name];
    const parsed = McpCallRequestSchema.safeParse({ server: serverId, tool: name, schema_hash: digest, arguments: args });
    if (!parsed.success) throw error("Invalid MCP tool arguments");
    let schema = validators.get(digest);
    try {
      if (!schema) {
        schema = { input: compileSchema(tool.inputSchema), output: tool.outputSchema && compileSchema(tool.outputSchema) };
        validators.set(digest, schema);
      }
    } catch {
      throw error("Unsupported pinned MCP tool schema");
    }
    if (!schema.input(parsed.data.arguments)) throw error("MCP tool arguments do not match the pinned input schema");
    return { request: parsed.data, output: schema.output };
  }

  server.setRequestHandler(ListToolsRequestSchema, async (_request, { signal }) => ({
    tools: [...(await verifiedTools(signal)).values()],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    if (blocked(config, serverId, params.name)) throw error("MCP tool blocked");
    if (params.task !== undefined) throw error("MCP tasks are unsupported");
    const analyzedGeneration = generation;
    const { request, output } = await requestFor(params.name, params.arguments ?? {}, signal);
    async function revalidate(): Promise<void> {
      if (generation !== analyzedGeneration) throw error("MCP catalog changed during policy evaluation or dispatch");
      await requestFor(params.name, request.arguments, signal);
      if (generation !== analyzedGeneration || signal.aborted) throw error("MCP catalog changed before dispatch");
    }
    function inspectResult(value: unknown): CallToolResult {
      if (value === rejectedToolCall) throw error("MCP upstream rejected the call");
      const result = toolResult.safeParse(value);
      if (!result.success) throw error("MCP call could not be executed safely");
      const parsed = result.data;
      if (output && !parsed.isError && !output(parsed.structuredContent)) {
        throw error("MCP result does not match the pinned output schema");
      }
      if (!outputAllowed(parsed, config.mode === "strict")) throw error("MCP tool result blocked by output inspection");
      return parsed;
    }
    let rawVerdict: unknown;
    try {
      rawVerdict = await policy.analyzeMcpCall(structuredClone(request), signal);
    } catch (cause) {
      if (config.mode !== "monitor" || !(cause instanceof PolicyUnavailable) || signal.aborted) {
        throw error("Security engine unavailable or returned an invalid verdict");
      }
      options.onMonitorFailure?.();
      rawVerdict = { decision: "ALLOW", findings: [] };
    }
    signal.throwIfAborted();
    if (isBlock(rawVerdict)) throw error("MCP call blocked by policy");
    const verdict = AnalysisResponseSchema.safeParse(rawVerdict);
    if (!verdict.success) throw error("Security engine unavailable or returned an invalid verdict");
    if (exceedsTier(verdict.data.tier, config.llm_routing.max_tier)) {
      throw error("Security engine exceeded the configured tier");
    }
    try {
      if (verdict.data.decision === "SANDBOX") {
        if (!config.sandbox.enabled) throw error("Sandbox disabled");
        await revalidate();
        const response = SandboxResponseSchema.parse(await policy.runSandbox({ type: "mcp_call", ...request }, signal));
        if (response.status !== "completed") throw error("MCP call could not be executed safely");
        return inspectResult(response.result);
      }
      let dispatched = false;
      const forward = async () => {
        if (dispatched) throw error("MCP call already dispatched");
        dispatched = true;
        await revalidate();
        const outbound = { name: request.tool, arguments: request.arguments };
        let response: unknown;
        try {
          response = await client.request({ method: "tools/call", params: outbound }, z.unknown(), { signal, timeout });
        } catch {
          if (attempted.has(outbound)) throw new UnknownMcpOutcome("Upstream call outcome is unknown");
          throw error("MCP call could not be dispatched");
        }
        return inspectResult(response);
      };
      return await (aroundForward ? aroundForward(forward, signal) : forward());
    } catch (cause) {
      if (cause instanceof ProxyError) throw cause;
      if (cause instanceof UnknownMcpOutcome) throw error("MCP call outcome is unknown. Verify upstream state before retrying");
      throw error("MCP call could not be executed safely");
    }
  });

  try {
    await connect(authorized, timeout, client, lifecycle, params => attempted.add(params));
    lifecycle?.throwIfAborted();
    await server.connect(correlated(downstream, "downstream"));
  } catch (cause) {
    await close();
    if (cause instanceof LaunchAuthorizationError) throw cause;
    throw new Error("ShieldMCP could not start the proxy");
  }
  return { close, closed };
}
