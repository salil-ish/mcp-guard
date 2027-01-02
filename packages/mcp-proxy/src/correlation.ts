import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CancelledNotificationSchema, isJSONRPCErrorResponse, isJSONRPCRequest, isJSONRPCResultResponse,
  type JSONRPCMessage, type RequestId,
} from "@modelcontextprotocol/sdk/types.js";

function isResponse(message: JSONRPCMessage) {
  return isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message);
}

// A correlated terminal RPC error settles a tools/call. Keep its untrusted
// message out of agent context and distinguish it from SDK timeout errors.
export const rejectedToolCall = Object.freeze({});

export function correlated(transport: Transport, side: "upstream" | "downstream", onToolSend?: (params: object) => void): Transport {
  // Keep wire IDs distinct from the SDK's numeric request IDs. In particular,
  // the SDK coerces response IDs to numbers and treats zero as absent on cancel.
  const seen = new Map<RequestId, number>();
  const active = new Map<number, RequestId>();
  const initializing = new Set<number>();
  const outgoing = new Map<number, { id: number; method: string }>();
  let issued = 0;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= Promise.resolve().then(() => transport.close());

  const wrapped: Transport = {
    get sessionId() { return transport.sessionId; },
    setProtocolVersion: version => transport.setProtocolVersion?.(version),
    close,
    async start() {
      transport.onclose = () => wrapped.onclose?.();
      transport.onerror = () => { void close().catch(() => {}); };
      transport.onmessage = (message, extra) => {
        if (closing) return;
        if (side === "upstream" && isResponse(message)) {
          if (typeof message.id !== "number" || !Number.isSafeInteger(message.id) || message.id < 0) {
            void close().catch(() => {});
            return;
          }
          const request = outgoing.get(message.id);
          if (!request) return;
          outgoing.delete(message.id);
          if (request.method === "tools/call" && isJSONRPCErrorResponse(message)) {
            wrapped.onmessage?.({ jsonrpc: "2.0", id: request.id, result: rejectedToolCall }, extra);
          } else {
            wrapped.onmessage?.({ ...message, id: request.id }, extra);
          }
          return;
        }
        if (side === "downstream" && isJSONRPCRequest(message)) {
          const id = message.id;
          if ((typeof id === "number" && !Number.isSafeInteger(id)) || seen.has(id) || seen.size >= 100_000) {
            void close().catch(() => {});
            return;
          }
          const internal = seen.size + 1;
          seen.set(id, internal);
          active.set(internal, id);
          if (message.method === "initialize") initializing.add(internal);
          wrapped.onmessage?.({ ...message, id: internal }, extra);
          return;
        }
        if (side === "downstream" && "method" in message && message.method === "notifications/cancelled") {
          const cancelled = CancelledNotificationSchema.safeParse(message);
          if (!cancelled.success) return;
          const id = cancelled.data.params.requestId;
          if (id === undefined) return;
          const internal = seen.get(id);
          if (internal === undefined || initializing.has(internal) || !active.delete(internal)) return;
          wrapped.onmessage?.({ ...message, params: { ...message.params, requestId: internal } }, extra);
          return;
        }
        wrapped.onmessage?.(message, extra);
      };
      await transport.start();
    },
    async send(message, options) {
      if (closing) throw new Error("MCP transport is closing");
      if (side === "upstream" && isJSONRPCRequest(message)) {
        if (typeof message.id !== "number" || message.id !== issued || issued >= 1_000_000) {
          void close().catch(() => {});
          throw new Error("MCP upstream request ID budget exhausted");
        }
        const id = ++issued;
        outgoing.set(id, { id: message.id, method: message.method });
        try {
          if (message.method === "tools/call" && message.params) onToolSend?.(message.params);
          await transport.send({ ...message, id }, options);
        } catch (error) {
          outgoing.delete(id);
          throw error;
        }
        return;
      }
      if (side === "upstream" && "method" in message && message.method === "notifications/cancelled") {
        const id = message.params?.requestId;
        if (typeof id !== "number") return;
        const wire = id + 1;
        const request = outgoing.get(wire);
        if (!request) return;
        outgoing.delete(wire);
        if (request.method !== "initialize") {
          await transport.send({ ...message, params: { ...message.params, requestId: wire } }, options);
        }
        return;
      }
      if (side === "downstream" && isResponse(message)) {
        const internal = message.id;
        if (typeof internal !== "number") return;
        const id = active.get(internal);
        if (id === undefined) return;
        active.delete(internal);
        initializing.delete(internal);
        await transport.send({ ...message, id }, { ...options, relatedRequestId: id });
        return;
      }
      await transport.send(message, options);
    },
  };
  return wrapped;
}
