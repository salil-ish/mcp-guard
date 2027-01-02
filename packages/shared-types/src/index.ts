import { parseDocument } from "yaml";
import { z } from "zod";

export const DecisionSchema = z.enum(["ALLOW", "SANDBOX", "BLOCK"]);
export const SeveritySchema = z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
export const TierSchema = z.enum(["tier0", "tier1", "tier2"]);
export function exceedsTier(reported: z.infer<typeof TierSchema> | undefined, maximum: z.infer<typeof TierSchema>): boolean {
  return reported !== undefined && TierSchema.options.indexOf(reported) > TierSchema.options.indexOf(maximum);
}

export const ModeSchema = z.enum(["monitor", "enforce", "strict"]);
const name = z.string().min(1).max(256);
const jsonObject = z.record(z.string(), z.json());
const digest = z.string().regex(/^[0-9a-f]{64}$/);

export const FindingSchema = z.strictObject({
  rule: name,
  severity: SeveritySchema,
  description: z.string().min(1),
  path: z.string().optional(),
});
export const McpCallRequestSchema = z.strictObject({
  server: name,
  tool: name,
  schema_hash: digest,
  arguments: jsonObject,
});
export const DiffRequestSchema = z.strictObject({
  diff: z.string(),
});
export const PackageRequestSchema = z.strictObject({
  ecosystem: name,
  name,
  version: name,
});
const command = z.strictObject({ command: name, args: z.array(z.string()) });
export const EventSchema = z.discriminatedUnion("type", [
  McpCallRequestSchema.extend({ type: z.literal("mcp_call") }),
  DiffRequestSchema.extend({ type: z.literal("diff") }),
  PackageRequestSchema.extend({ type: z.literal("package") }),
  command.extend({ type: z.literal("command") }),
]);
export const AnalysisResponseSchema = z.strictObject({
  decision: DecisionSchema,
  findings: z.array(FindingSchema),
  tier: TierSchema.optional(),
});
export const SandboxRequestSchema = z.discriminatedUnion("type", [
  McpCallRequestSchema.extend({ type: z.literal("mcp_call") }),
  DiffRequestSchema.extend({ type: z.literal("diff") }),
  command.extend({ type: z.literal("command") }),
]);
export const SandboxResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("completed"), result: z.json() }),
  z.strictObject({ status: z.literal("failed") }),
]);

export const GuardConfigSchema = z.strictObject({
  mode: ModeSchema.default("enforce"),
  llm_routing: z.strictObject({ max_tier: TierSchema.default("tier0") }).prefault({}),
  mcp_firewall: z.strictObject({
    allowed_servers: z.array(name).default([]),
    blocked_tools: z.array(name).default([]),
    manifest: z.record(name, z.record(name, digest)).default({}),
    timeout_ms: z.number().int().min(1).max(60_000).default(2_000),
  }).prefault({}),
  sandbox: z.strictObject({ enabled: z.boolean().default(false) }).prefault({}),
  rollback: z.strictObject({
    retention_checkpoints: z.number().int().min(1).max(1_000).default(10),
  }).prefault({}),
});

export function parseGuardConfig(source: string): GuardConfig {
  const document = parseDocument(source, { uniqueKeys: true });
  if (document.errors.length || document.warnings.length) {
    throw new Error("Invalid guard.config.yaml");
  }
  return GuardConfigSchema.parse(document.contents === null ? {} : document.toJS({ maxAliasCount: 0 }));
}

export type Decision = z.infer<typeof DecisionSchema>;
export type Severity = z.infer<typeof SeveritySchema>;
export type Tier = z.infer<typeof TierSchema>;
export type Mode = z.infer<typeof ModeSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type Event = z.infer<typeof EventSchema>;
export type McpCallRequest = z.infer<typeof McpCallRequestSchema>;
export type DiffRequest = z.infer<typeof DiffRequestSchema>;
export type PackageRequest = z.infer<typeof PackageRequestSchema>;
export type AnalysisResponse = z.infer<typeof AnalysisResponseSchema>;
export type SandboxRequest = z.infer<typeof SandboxRequestSchema>;
export type SandboxResponse = z.infer<typeof SandboxResponseSchema>;
export type GuardConfig = z.infer<typeof GuardConfigSchema>;
