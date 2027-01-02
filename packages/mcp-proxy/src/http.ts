import { parseDocument } from "yaml";
import {
  AnalysisResponseSchema, SandboxResponseSchema,
  type AnalysisResponse, type DiffRequest, type McpCallRequest, type SandboxRequest, type SandboxResponse,
} from "@shieldmcp/shared-types";

export function serviceUrl(value: string): URL {
  const authority = /^(https?):\/\/([^/?#]+)/.exec(value)?.[2];
  if (!authority || authority.includes("@") || /[\s\\#\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("Invalid HTTP service URL");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid HTTP service URL");
  }
  const loopback = /^(127\.0\.0\.1|\[::1\])(:\d+)?$/.test(authority);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username || url.password || url.hash) {
    throw new Error("Use HTTPS or numeric loopback HTTP without URL credentials or fragments");
  }
  return url;
}

function serviceBase(value: string): URL {
  const url = serviceUrl(value);
  const path = /^https?:\/\/[^/?#]+(\/[^?#]*)?$/.exec(value)?.[1] ?? "";
  // Accept unambiguous reverse-proxy prefixes without decoding, traversal or
  // silent URL normalization before attaching a service credential.
  if (value.includes("?") || !/^(?:\/[a-zA-Z0-9._~-]+)*\/?$/.test(path)
      || path.split("/").some(segment => segment === "." || segment === "..")) {
    throw new Error("Invalid policy or sandbox URL prefix");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

export class PolicyUnavailable extends Error {}

function parseAnalysis(value: unknown): AnalysisResponse {
  // A denial stands on its own. Ancillary metadata may be unusable.
  const validated = AnalysisResponseSchema.safeParse(value);
  if (validated.success) return validated.data;
  if (isBlock(value)) return { decision: "BLOCK", findings: [] };
  throw validated.error;
}

export function isBlock(value: unknown): boolean {
  return typeof value === "object" && value !== null && Object.hasOwn(value, "decision")
    && (value as { decision: unknown }).decision === "BLOCK";
}

const maxResponse = 4 * 1024 * 1024;

export class PolicyClient {
  private readonly engine: URL;
  private readonly sandbox?: URL;

  constructor(engine: string, private readonly timeoutMs: number, sandbox?: string, private readonly token?: string, private readonly sandboxToken?: string) {
    if (token && token === sandboxToken) throw new Error("Policy and sandbox require separate bearer credentials");
    this.engine = serviceBase(engine);
    this.sandbox = sandbox === undefined ? undefined : serviceBase(sandbox);
  }

  async analyzeMcpCall(request: McpCallRequest, signal?: AbortSignal): Promise<AnalysisResponse> {
    return parseAnalysis(await this.post(this.engine, "v1/analyze/mcp-call", request, signal));
  }

  async analyzeDiff(request: DiffRequest): Promise<AnalysisResponse> {
    return parseAnalysis(await this.post(this.engine, "v1/analyze/diff", request));
  }

  async runSandbox(request: SandboxRequest, signal?: AbortSignal): Promise<SandboxResponse> {
    if (!this.sandbox) throw new Error("Sandbox runner is unavailable");
    return SandboxResponseSchema.parse(await this.post(this.sandbox, "v1/sandbox/run", request, signal));
  }

  private async post(base: URL, path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    try {
      const deadline = AbortSignal.timeout(this.timeoutMs);
      const token = base === this.engine ? this.token : this.sandboxToken;
      const request = new Request(new URL(path, base), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      const response = await fetch(request).catch((cause: unknown) => {
        signal?.throwIfAborted();
        // Only an absent response can qualify for monitor fallback. An HTTP
        // response that is rejected, ambiguous or interrupted fails closed.
        if (cause instanceof TypeError && cause.cause instanceof Error
            && ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(
              (cause.cause as NodeJS.ErrnoException).code ?? "")) {
          throw new PolicyUnavailable("Security service did not respond");
        }
        throw cause;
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
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
      const result: unknown = JSON.parse(text);
      const document = parseDocument(text, { schema: "json", uniqueKeys: true, logLevel: "silent" });
      if (document.errors.length || document.warnings.length) throw new Error("Invalid service JSON");
      return result;
    } catch (cause) {
      if (cause instanceof PolicyUnavailable) throw cause;
      throw new Error("ShieldMCP service request failed");
    }
  }
}
