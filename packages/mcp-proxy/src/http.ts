import {
  AnalysisResponseSchema, SandboxResponseSchema,
  type AnalysisResponse, type DiffRequest, type McpCallRequest, type SandboxRequest, type SandboxResponse,
} from "@shieldmcp/shared-types";

export function serviceUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid HTTP service URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username || url.password || url.hash) {
    throw new Error("Use HTTPS or loopback HTTP without URL credentials or fragments");
  }
  return url;
}

const maxResponse = 4 * 1024 * 1024;

export class PolicyClient {
  private readonly engine: URL;
  private readonly sandbox?: URL;

  constructor(engine: string, private readonly timeoutMs: number, sandbox?: string, private readonly token?: string) {
    this.engine = serviceUrl(engine);
    this.sandbox = sandbox === undefined ? undefined : serviceUrl(sandbox);
  }

  async analyzeMcpCall(request: McpCallRequest, signal?: AbortSignal): Promise<AnalysisResponse> {
    return AnalysisResponseSchema.parse(await this.post(this.engine, "/v1/analyze/mcp-call", request, signal));
  }

  async analyzeDiff(request: DiffRequest): Promise<AnalysisResponse> {
    return AnalysisResponseSchema.parse(await this.post(this.engine, "/v1/analyze/diff", request));
  }

  async runSandbox(request: SandboxRequest, signal?: AbortSignal): Promise<SandboxResponse> {
    if (!this.sandbox) throw new Error("Sandbox runner is unavailable");
    return SandboxResponseSchema.parse(await this.post(this.sandbox, "/v1/sandbox/run", request, signal));
  }

  private async post(base: URL, path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    try {
      const deadline = AbortSignal.timeout(this.timeoutMs);
      const response = await fetch(new URL(path, base), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.token && base === this.engine ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("Invalid service response");
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxResponse) {
          await reader.cancel();
          throw new Error("Oversize service response");
        }
        chunks.push(value);
      }
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
    } catch {
      throw new Error("ShieldMCP service request failed");
    }
  }
}
