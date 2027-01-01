import { expect, it } from "vitest";
import { AnalysisResponseSchema, EventSchema, parseGuardConfig, SandboxResponseSchema } from "../src/index.js";

it("validates tagged events and strict verdicts", () => {
  expect(EventSchema.parse({ type: "mcp_call", server: "local", tool: "read", schema_hash: "0".repeat(64), arguments: { path: "a" } }).type).toBe("mcp_call");
  expect(AnalysisResponseSchema.parse({ decision: "ALLOW", findings: [], tier: "tier0" }).decision).toBe("ALLOW");
  expect(EventSchema.safeParse({ type: "diff", diff: 42 }).success).toBe(false);
  expect(AnalysisResponseSchema.safeParse({ decision: "UNKNOWN", findings: [] }).success).toBe(false);
  expect(AnalysisResponseSchema.safeParse({ decision: "ALLOW", findings: [], bypass: true }).success).toBe(false);
  expect(SandboxResponseSchema.safeParse({ status: "failed", result: {} }).success).toBe(false);
});

it("validates YAML with safe defaults and rejects ambiguous or unknown policy", () => {
  expect(parseGuardConfig("mode: strict\nrollback:\n  retention_checkpoints: 3").rollback.retention_checkpoints).toBe(3);
  expect(parseGuardConfig("").mcp_firewall.allowed_servers).toEqual([]);
  for (const invalid of [
    "null", "mode: enforce\nmode: monitor", "mode: maybe", "rollback: { retention_checkpoints: 0 }",
    "mcp_firewall: { unknown: true }", "mcp_firewall: { manifest: { server: { tool: bad } } }",
    "mode: &mode enforce\nsandbox: *mode",
  ]) expect(() => parseGuardConfig(invalid)).toThrow();
});
