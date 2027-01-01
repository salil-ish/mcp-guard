import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { startProxy, type ProxyOptions } from "./proxy.js";

export async function listenSse(port: number, options: ProxyOptions) {
  if (!options.config.mcp_firewall.allowed_servers.includes(options.serverId)) throw new Error("MCP server is not allowed");
  const sessions = new Map<string, SSEServerTransport>();
  const pending = new Set<Promise<unknown>>();
  const proxies = new Set<Awaited<ReturnType<typeof startProxy>>>();
  const host = "127.0.0.1";
  let origin = "";
  const http = createServer((req, res) => {
    const handle = async () => {
      if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
        res.writeHead(403).end();
        return;
      }
      const url = new URL(req.url ?? "/", origin);
      if (req.method === "GET" && url.pathname === "/sse") {
        if (sessions.size >= 16) {
          res.writeHead(503).end();
          return;
        }
        const transport = new SSEServerTransport("/messages", res);
        sessions.set(transport.sessionId, transport);
        res.on("close", () => {
          sessions.delete(transport.sessionId);
          void transport.close().catch(() => {});
        });
        const proxy = await startProxy(transport, options);
        proxies.add(proxy);
        void proxy.closed.then(() => proxies.delete(proxy));
        if (res.destroyed) await proxy.close();
        return;
      }
      const session = sessions.get(url.searchParams.get("sessionId") ?? "");
      if (req.method === "POST" && url.pathname === "/messages" && session) {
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
      const stopped = new Promise<void>(resolve => http.close(() => resolve()));
      await Promise.allSettled([...sessions.values()].map(session => session.close()));
      http.closeAllConnections();
      await Promise.allSettled(pending);
      await Promise.allSettled([...proxies].map(proxy => proxy.close()));
      await stopped;
    },
  };
}
