# Harden ShieldMCP Track A and verify local release gates

Related issues [#6](https://github.com/salil-ish/mcp-guard/issues/6), [#7](https://github.com/salil-ish/mcp-guard/issues/7), [#8](https://github.com/salil-ish/mcp-guard/issues/8), and [#9](https://github.com/salil-ish/mcp-guard/issues/9).

## Changes

- **#6 — Shared contracts.** Validate verdicts at the service and proxy boundaries. Keep explicit BLOCK authoritative when ancillary metadata is malformed, and refuse ambiguous responses in every mode.
- **#7 — MCP proxy.** Validate arguments and successful structured results against pinned schemas, inspect direct and sandbox results with the existing Guard, invalidate approvals after catalog-change notifications, and bound legacy SSE sessions and incomplete requests. Correlate request IDs independently on each protocol leg and suppress stale replies.
- **#8 — Checkpoints and rollback.** Keep cooperative locking and checked, no-overwrite restoration. Batch independent metadata checks and stream replacement blobs through one Git process. Suspend direct dispatch after uncertainty and keep recovery checkpoints usable after known refusals.
- **#9 — CLI and packaging.** Require trusted policy selection, confine the upstream working directory, separate wrapper and upstream environment configuration, preserve service URL prefixes, and make unstaged diff coverage visible. Install-test the standalone CLI and both internal packages alongside the scoped MVP package.
- Upgrade the test stack to patched Vitest and V8 coverage 4.1.12 with Vite 6.4.6 while retaining the Node 20, 22 and 24 matrix.

## Verification

- Type checks, builds, all 43 tests with coverage, and offline tarball entry-point checks passed on Node 20, 22, and 24. The standard suite passed on Node 24. Both the full and production npm audits reported zero vulnerabilities.
- Temporary repositories verified byte-preserving restoration, collision refusal, and recovery when a replacement object is unavailable.
- Small-fixture checkpoint and rollback p95 were 132.0 ms and 202.7 ms. Larger-fixture p95 was 243.5 ms and 340.7 ms, respectively.
- See the [release-readiness review](TRACK_A_RELEASE_REVIEW.md) for both audit dispositions, the npm results, and benchmark methodology.

## Release gates

- [ ] Validate live FastAPI payloads, base URL routing, bearer scope, and error semantics.
- [ ] Verify untrusted server startup and tool execution with the production sandbox runner.
- [ ] Verify live Cursor, Claude Code, and Codex client migration and SSE authorization.

These gates remain open. The local fixtures establish wrapper behavior without validating production deployments.
