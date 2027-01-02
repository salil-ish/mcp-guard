# ShieldMCP shared contracts

Import the compiled TypeScript types, Zod validators, and `parseGuardConfig` from `@shieldmcp/shared-types`.

| Policy key | Meaning |
| --- | --- |
| `mode` | `monitor`, `enforce` (default), or `strict` |
| `llm_routing.max_tier` | Maximum reported engine tier, default `tier0`. The client can check a returned tier after analysis. Model selection and reporting depend on the engine |
| `mcp_firewall.allowed_servers` | Exact server IDs. Empty denies all |
| `mcp_firewall.blocked_tools` | Exact tool names or `server/tool` pairs |
| `mcp_firewall.manifest` | Server ID → tool name → lowercase SHA-256 |
| `mcp_firewall.timeout_ms` | Per-operation timeout, default 2000 ms |
| `sandbox.enabled` | Permit use of a configured sandbox runner, default false |
| `rollback.retention_checkpoints` | Count of retained local checkpoints, default 10 |

Events carry a `type` of `mcp_call`, `diff`, `command`, or `package`. Findings carry a rule, severity, description, and optional path. The three `/v1/analyze/*` routes accept the corresponding request shape without the event tag and return a decision, findings, and optional tier. The sandbox accepts a tagged request and returns `completed` with a JSON result or `failed`.

These wire contracts are proposed. The source tree has no FastAPI models. The engine owner needs to confirm body and verdict fields, error behavior, payload limits and routing. The sandbox owner needs to confirm trusted server resolution from server ID, invocation context, isolation guarantees, result schemas and authentication. The client and release owners need to confirm policy rollout and package ownership. Keep the existing `Guard` API and lowercase MVP severities available to existing consumers. Verify with `npm run build` and `npx vitest run packages/shared-types`.
