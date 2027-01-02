import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { startProxy, type ProxyOptions } from "./proxy.js";
import { authorizeUpstream } from "./launch.js";

export async function listenSse(port: number, options: ProxyOptions, accessToken: string) {
  if (!options.config.mcp_firewall.allowed_servers.includes(options.serverId)) throw new Error("MCP server is not allowed");
  authorizeUpstream(options.serverId, options.upstream, options.launchPolicy);
  if (!/^[A-Za-z0-9._~+/-]{32,256}={0,2}$/.test(accessToken ?? "")) {
    throw new Error("Downstream SSE requires a strong bearer token");
  }
  if (options.upstream.type === "sse"
      && new Headers(options.upstream.headers).get("authorization") === `Bearer ${accessToken}`) {
    throw new Error("Downstream and upstream SSE require separate bearer credentials");
  }
  const expected = Buffer.from(`Bearer ${accessToken}`);
  const sessions = new Map<string, SSEServerTransport>();
  const pending = new Set<Promise<unknown>>();
  const proxies = new Set<Awaited<ReturnType<typeof startProxy>>>();
  const host = "127.0.0.1";
  let origin = "";
  let stopping = false;
  const requestTimeout = Math.min(10_000, Math.max(1_000, options.config.mcp_firewall.timeout_ms));
  const http = createServer({
    headersTimeout: Math.min(5_000, requestTimeout), requestTimeout, connectionsCheckingInterval: 250, keepAliveTimeout: 2_000,
  }, (req, res) => {
    const handle = async () => {
      if (stopping) {
        res.writeHead(503).end();
        return;
      }
      if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
        res.writeHead(403).end();
        return;
      }
      const authorization = Buffer.from(req.headers.authorization ?? "");
      if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
        res.writeHead(401, { "www-authenticate": "Bearer" }).end();
        return;
      }
      const target = /^(\/sse|\/messages)(\?[^#]*)?$/.exec(req.url ?? "");
      if (!target) {
        res.writeHead(404).end();
        return;
      }
      const url = new URL(target[0], origin);
      if (req.method === "GET" && target[1] === "/sse" && target[2] === undefined) {
        if (sessions.size >= 16) {
          res.writeHead(503).end();
          return;
        }
        const transport = new SSEServerTransport("/messages", res);
        sessions.set(transport.sessionId, transport);
        const disconnected = new AbortController();
        res.on("close", () => {
          disconnected.abort();
          void transport.close().catch(() => {});
        });
        let proxy: Awaited<ReturnType<typeof startProxy>>;
        try {
          proxy = await startProxy(transport, options, disconnected.signal);
        } catch (error) {
          sessions.delete(transport.sessionId);
          throw error;
        }
        proxies.add(proxy);
        void proxy.closed.then(() => {
          proxies.delete(proxy);
          sessions.delete(transport.sessionId);
        });
        if (res.destroyed) await proxy.close();
        return;
      }
      const ids = url.searchParams.getAll("sessionId");
      const session = ids.length === 1 ? sessions.get(ids[0]) : undefined;
      if (req.method === "POST" && target[1] === "/messages" && session) {
        await session.handlePostMessage(req, res);
        return;
      }
      res.writeHead(404).end();
    };
    const operation = handle().catch(() => {
      if (!res.headersSent && !res.destroyed) res.writeHead(502);
      res.end();
    });
    pending.add(operation);
    void operation.finally(() => pending.delete(operation));
  });
  http.maxConnections = 64;
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, () => {
      http.removeListener("error", reject);
      origin = `http://${host}:${(http.address() as AddressInfo).port}`;
      resolve();
    });
  });
  return {
    url: `${origin}/sse`,
    async close() {
      stopping = true;
      const stopped = new Promise<void>(resolve => http.close(() => resolve()));
      await Promise.allSettled([...sessions.values()].map(session => session.close()));
      http.closeAllConnections();
      await Promise.allSettled(pending);
      await Promise.allSettled([...proxies].map(proxy => proxy.close()));
      await stopped;
    },
  };
}
