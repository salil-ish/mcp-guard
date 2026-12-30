## Summary

<!-- What does this PR change and why? Link related issue(s), e.g. Closes #123 -->

## Track

- [ ] Track A — MCP Proxy / CLI / Shared Types (`packages/mcp-proxy`, `packages/cli`, `packages/shared-types`)
- [ ] Track B — Static Engine & Rules (`services/security-engine/app/api`, `services/security-engine/app/static`, `rules/`)
- [ ] Track C — AI Triage & RAG (`services/security-engine/app/core`, `services/security-engine/app/rag`)
- [ ] Track D — Sandbox / IDE / Benchmarks / CI/CD (`services/sandbox-runner`, `packages/ide-extension`, `benchmarks/`, `.github/`)
- [ ] Docs / Other

## Security & Reliability Checklist

- [ ] **Fail-closed:** Timeouts, errors, or unknown verdicts cannot silently `ALLOW` in `enforce` / `strict` mode.
- [ ] **No raw secrets:** Secrets, tokens, and `.env` values are never forwarded to LLMs, RAG, telemetry, or logs.
- [ ] **No shell interpolation:** Subprocesses use argument arrays with `shell: false`.
- [ ] **Synthetic fixtures only:** Tests and `benchmarks/` contain no real credentials or live malicious targets.
- [ ] **Contract sync:** Any change to `packages/shared-types/` or FastAPI schemas is mirrored across consumers.

## Performance / Token Impact (if applicable)

- **Tier touched:** `N/A` / `Tier 0` / `Tier 1` / `Tier 2` / `Git plumbing`
- **Measured latency / tokens:** <!-- e.g., Tier 0 p95: 18ms, 0 tokens -->

## Verification

<!-- Commands run and test results -->
- [ ] Unit/integration tests added or updated
- [ ] CI and CodeRabbit checks reviewed
