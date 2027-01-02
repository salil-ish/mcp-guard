# Proposed Track A isolated MCP session contract

**Status.** This is a handoff for the sandbox runner and FastAPI owners. It defines the integration requirements for an isolated-session adapter. This branch changes neither shared wire schemas nor deployed endpoints. Untrusted upstreams fail closed until the adapter and a real deployment pass the acceptance checks below. The existing `/v1/sandbox/run` endpoint can route an individual operation for an already authorized upstream. A successful legacy response supplies no evidence about isolated startup or discovery.

## Trust and identity

The operator provisions the runner's endpoint, service identity, assertion verification trust, and accepted isolation profile independently of the workspace, tool descriptors, and upstream process. A deployment acceptance record identifies the verified runner and profile. ShieldMCP must authenticate and authorize the runner on every operation and verify a fresh runner assertion from the configured trust source. A self-reported flag, URL, HTTP success, or generic bearer token is insufficient evidence of isolation.

The runner resolves an authorized tenant and server ID against its own registry. The registry pins an immutable executable and dependency image, arguments, work directory, and allowed environment and mounts. The client never supplies a host command, runtime options, arbitrary path, environment values, or an override to weaken isolation. The runner configures OS-level enforcement before starting any upstream process or running any discovery code.

## Proposed operations

The names and fields below are logical operations. The owners must agree on version negotiation, encoding, transport, credentials, and error codes before implementing or publishing shared wire types.

| Operation | Required inputs and guarantees |
| --- | --- |
| **Open session** | The authenticated caller sends tenant/server ID, fresh challenge, required contract version and isolation profile. The runner creates a bounded lease and returns an authenticated assertion binding the challenge, caller/tenant, server ID, isolated instance ID, immutable runtime identity, effective profile, protocol version, and expiration. The client accepts only an enrolled runner and profile. Open must never start on the host as fallback. |
| **Discover tools** | The authenticated session returns the MCP tool descriptors and a catalog generation bound to the same instance. The runner enforces page limits and timeouts. ShieldMCP hashes the full descriptors, requires approved pins before calls, and invalidates stale authorizations when the generation changes. Discovery for initial manifest review uses the same isolated startup path. |
| **Run tool** | Require session/lease ID, unique request ID, approved tool name, arguments, reviewed descriptor digest and catalog generation. The runner atomically verifies the instance and catalog binding before execution and rejects mismatches without starting the call. Preserve MCP results and structured content for proxy-side validation. Refuse execution after a session expires or changes identity. A verified isolated session keeps ALLOW or SANDBOX execution in that boundary. BLOCK never dispatches. |
| **Cancel / get outcome** | Cancellation targets the same session and request ID, and is best-effort. The runner reports whether the request was never dispatched, completed, or has an unknown outcome. A timeout or disconnect alone cannot prove that a tool stopped or had no effects. Never replay an uncertain dispatch automatically. |
| **Close session** | An idempotent request revokes the lease, terminates the entire process tree, releases resources, and reports termination or an unknown state. Lease expiry performs cleanup even when the wrapper disappears. Unknown termination requires investigation, and tooling must not report a clean shutdown without evidence. |

## Deployment acceptance

- **Sandbox runner owners** verify isolation before startup, discovery, and calls. Use a real isolated deployment with disposable server images. Verify separate OS privileges, filesystem and secret isolation, explicit mount rules, default-deny network access, process and resource limits, and termination of descendants. Verify immutable runtime identity, request/tenant binding, no host fallback, and cleanup under timeout or runner failure.
- **FastAPI owners** confirm that the existing MCP analysis request continues to bind the tool, arguments, and descriptor digest. Agree on any eventual additions and their rollout before changing the shared contract. Policy error handling must preserve explicit denial.
- **ShieldMCP and IDE owners** agree on a compatibility and integration fixture suite. Verify unknown runner/profile, bad or stale assertions, cross-tenant requests, catalog change, lease expiry and uncertain outcomes fail closed. Check live IDE startup, discovery, denial and cancellation using the approved runner.
- Test doubles may check message validation and rejection. The release gate requires operational evidence from a real isolated deployment, review by the responsible track owners, and explicit operator enrollment.

See the [MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) for stdio behavior and [Node.js child process documentation](https://nodejs.org/api/child_process.html) for host process launch and termination semantics.
