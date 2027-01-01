# ShieldMCP MCP proxy

The proxy uses the MCP SDK on each leg. It accepts an SDK transport through `startProxy`, or serves legacy HTTP+SSE on loopback through `listenSse`. Each downstream SSE session gets its own upstream MCP connection. Upstreams can be stdio or legacy SSE. The proxy exposes tool discovery and calls. Resources, prompts, callbacks, tasks, and Streamable HTTP are outside this version's scope.

Policy first authorizes the configured server ID and filters blocked tools. Discovery checks the complete remaining catalog against its manifest. `hashTool` hashes the SDK tool descriptor as canonical JSON with sorted object keys and ordered arrays. The pin covers descriptions, input and output schemas, annotations and other advertised tool fields. `inspectManifest` emits candidate pins for review. Applying changes to trusted configuration and reconnecting is required after a mismatch quarantines a session.

Each call verifies a fresh catalog, submits arguments and the pinned hash to `/v1/analyze/mcp-call`, and verifies the catalog again immediately before delegating. `BLOCK` denies the operation. `SANDBOX` sends it exclusively to the configured, enabled sandbox runner and validates the MCP-shaped result. Engine communication or validation errors block in enforce and strict modes. Monitor mode permits calls on engine failure after local checks. Explicit deny, pinning, and sandbox policy apply in every mode.

Descriptions and payloads are untrusted data. Proxy errors omit upstream payloads and stdio server stderr is discarded. Configure only trusted engine and sandbox endpoints, since tool arguments are sent there. Servers can still change implementation without changing the descriptor. Legacy MCP has no atomic schema precondition for tool calls, so a server can also change its catalog between verification and dispatch. Separate isolation of upstream startup and native effects is outside the proxy.

With dependencies installed, run `npm run build && npx vitest run packages/mcp-proxy`. Fixtures exercise stdio and both legacy SSE legs, concurrent requests, pinning and mutation, policy denials, timeout, malformed responses, and sandbox payload routing.
