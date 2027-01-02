# ShieldMCP Track A release-readiness review

Scope covers all 17 findings in the [Track A review](TRACK_A_REVIEW.md) and the Gemini findings supplied for the final review. [Prior remediation report](TRACK_A_REMEDIATION.md) records the original fixes, dispositions, and earlier measurements. Track A is ready for code review subject to the local verification below. Production release gates remain open.

The follow-up adds an explicit startup grant and denies untrusted upstreams locally. Production support for those upstreams still requires the [proposed isolated-session runner contract](TRACK_A_SANDBOX_SESSION_CONTRACT.md).

## Audit cross-reference

The numbers in the second column refer to rows in the Track A review.

| Gemini finding | Track A | Status and local evidence |
| --- | --- | --- |
| Runtime MCP response inspection | 10, 14 | **Verified.** Both stdio/legacy SSE and sandbox results are checked at runtime. Fixtures exercise plain text, invalid responses, nested structured content, and pinned output schema mismatches. An explicit result is required, and disallowed content is withheld. |
| Explicit BLOCK in monitor mode | 9 | **Verified.** BLOCK with invalid auxiliary metadata still denies. Duplicate, malformed, partial, HTTP error and over-tier replies fail closed. Only recognized connection-establishment errors qualify for monitor fallback. HTTP fixtures cover the distinction. |
| Guard thresholds and limitations | 10, 14 | **Verified with limitations.** All modes withhold high and critical findings. Strict adds medium and rejects opaque media. Heuristics can flag legitimate URLs or miss payloads that require decoding or cross-response composition. Tests compare strict and enforce behavior. |
| Workspace-local configuration integrity | 12 | **Verified on Unix with limits.** The CLI requires an explicit selection and checks ownership, modes, symlinks, file identity and link count. Tests cover untrusted mode bits and invalid paths. A workspace-local policy remains trusted only as far as the workspace and IDE launch profile. Same-UID writes and Windows ACL enforcement remain outside the tested boundary. |
| Wrapper and upstream environment isolation | 3, 12 | **Verified for wrapper-provided environment.** Client config migration removes upstream environment and cwd from the wrapper process. Protected sidecars store literal values. Named service credentials and their exact aliases are refused upstream, and SSE bearer roles remain distinct. SDK defaults and filesystem access remain governed by the host. |
| JSON-RPC ID correlation | 8 | **Verified.** Downstream wire ID types are preserved. Each leg bounds IDs, maps cancellation and discards stale replies. In-memory and concurrent stdio fixtures cover zero, string IDs, duplicate replies and late results. |
| Checkpoint recovery after tool errors | 11 | **Verified.** Failed preparation and terminal replies rejected by inspection do not permanently pause subsequent direct calls. Attempted dispatch without a terminal reply pauses them. CLI fixtures cover all three states. Restarting does not settle an earlier call or coordinate with other wrappers. |
| Runtime input validation and strict semantics | 9, 14 | **Verified.** Pinned JSON Schema gates dispatch in all modes. Tests reject invalid arguments before analysis and verify strict output restrictions. Supported dialects are 2020-12 and explicit draft-07. Remote references and unsupported keywords fail closed. |
| Git concurrency, unsupported states, collisions, and untracked diff coverage | 1, 2, 5, 6, 13, 16 | **Verified with defined coverage.** The Git index lock, commit and branch checks, immutable target, pre-staging, and no-overwrite installation remain in place. Fixtures cover interrupted, sparse/skip-worktree and partial repositories, private modes, collisions, and a missing replacement object. Checkpoints preserve nonignored untracked files. Diff scans report excluded untracked paths without sending their contents. An unstaged strict scan refuses incomplete coverage. Staging the path includes it. |
| Engine URL prefixes | Additional | **Fixed.** Engine and sandbox paths extend validated base prefixes instead of discarding them. The HTTP fixture verifies prefixed routes and independent bearer credentials. Queries, ambiguous or encoded path components, credentials, and redirects are refused. |
| Workspace path containment | 1, 12 | **Fixed for CLI scope.** The canonical upstream cwd must be in the selected workspace, and checkpoint commands require the actual repository root. Diff scans remain scoped to the launch subtree. The fixtures reject absolute and symlink cwd escapes and subdirectory checkpoints. The cwd check does not sandbox upstream file access. |
| SSE session limits and request timeouts | 3 | **Verified.** There are at most 16 starting or open sessions and 64 TCP connections. A session retains its slot through cleanup. HTTP deadlines bound incomplete requests separately from the SSE stream lifetime. Loopback tests exercise saturation, timeout and capacity recovery, and a partial authenticated POST. |
| Schema generation consistency during analysis | 7, 14 | **Fixed for announced changes.** The generation used for validation is checked again immediately before direct or sandbox dispatch. A test sends a catalog-change notification during analysis while the descriptor remains identical and verifies the call is rejected. Silent upstream implementation changes and execution-side binding remain integration work. |

Track A finding 4 is still open for isolated discovery and startup. Finding 15 is still open for real FastAPI and runner interoperability. Finding 17 was checked through local tarball installation and package entry points. Findings 13 and 16 remain documented storage and benchmark limitations.

## Git profile and integrity

The earlier 490.7 ms larger-fixture rollback p95 included a full recovery checkpoint. A disposable copy with phase timers over 12 measured rollback cycles and three warmups showed these medians. Individual phase medians are not additive.

| Phase | Before optimization |
| --- | ---: |
| Initial rollback metadata and index verification | 40.3 ms |
| Recovery checkpoint | 219.1 ms |
| Replacement pre-staging | 77.1 ms |
| Worktree installation and index commit | 24.7 ms |

Recovery capture repeatedly checked worktree paths, then hashed the opened files and published the recovery ref. Those safety checks remain in place. Independent metadata reads now run in bounded batches. Replacement blobs now stream through one `git cat-file --batch` process. The wrapper checks each reply's object ID, type, length, delimiter and stream completion before touching the worktree. Tests verify exact staged and unstaged bytes, binary and large blobs, recovery refs, and intact files and index when any replacement object is unavailable. Rollback remains non-atomic across multiple files and requires a quiescent, supported Git worktree. It cannot protect against processes bypassing cooperative Git locks, concurrent directory replacement by an equivalent-privilege process, or sharing the checkpoint object store with an untrusted principal.

The final benchmark used Linux and Node 24.22.1 with 30 measured checkpoint and rollback cycles per fixture after three warmups. Each cycle checked restored bytes and Git HEAD. The 300 ms budget applies to the small fixture.

| Fixture | Earlier checkpoint p95 | Earlier rollback p95 | Final checkpoint p95 | Final rollback p95 |
| --- | ---: | ---: | ---: | ---: |
| 42 tracked files, 2 edits | 147.5 ms | 221.4 ms | 132.0 ms | 202.7 ms |
| 252 tracked files, 18 edits | 301.4 ms | 490.7 ms | 243.5 ms | 340.7 ms |

The small fixture passed. Larger rollback p95 was about 31% lower than the earlier measurement and remains above 300 ms. Fixture timings and the separate profile describe this host and workload.

## Development dependency exposure

The original npm totals counted affected packages, including transitive impact. They did not represent four independent critical root causes or six independent moderate root causes. The affected package entries were critical `tinypool`, `vite`, `vitest`, and `@vitest/coverage-v8`, and moderate `@vitest/mocker`, `esbuild`, `glob`, `minimatch`, `test-exclude`, and `vite-node`.

- Tinypool 1.x was present in the development test worker stack. Its critical worker-option issues require prototype pollution in the calling process. The repository's trusted test scripts do not route MCP or application input into worker options. Untrusted test code in a developer or CI process remains privileged by design. Vitest 4 removes Tinypool from this dependency tree. [Worker initialization advisory](https://github.com/advisories/GHSA-5gmw-xhrv-c9v3) · [Worker dispatch advisory](https://github.com/advisories/GHSA-85c8-ppgw-ccpr)
- The direct critical Vite and Vitest issues require reachable development or UI server surfaces. The repository executes batch test and coverage commands, with no hosted UI, browser mock API, or network-exposed Vite server configured. The old transitive stack could still expose these surfaces when developers start those features themselves. The production ShieldMCP CLI does not ship the Vite or Vitest servers. [Vite advisory](https://github.com/advisories/GHSA-p4f5-76q4-ffq7) · [Vitest UI advisory](https://github.com/advisories/GHSA-5xrq-8626-4rwp) · [Mock file read advisory](https://github.com/advisories/GHSA-82fw-gwwq-j7x9) · [Mock registration advisory](https://github.com/advisories/GHSA-qxg6-89mg-rqv8) · [esbuild server advisory](https://github.com/advisories/GHSA-67mh-4wv8-2f99)
- Glob and Minimatch were used through the development coverage tree. Their traversal, cancellation, escaping, and denial-of-service flaws affect calls with the relevant options, paths, or patterns. This checkout uses fixed coverage globs over trusted fixtures and does not accept remote scan patterns. Vitest 4 coverage removes the old `test-exclude` / Glob / Minimatch chain that the audit flagged. [Glob cancellation](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) · [Glob matching](https://github.com/advisories/GHSA-ph72-6qx5-m2gq) · [Glob exclusions](https://github.com/advisories/GHSA-w4g8-mp59-hhc3) · [Minimatch amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249) · [Minimatch escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4)

The compatible upgrade pins Vitest and V8 coverage at 4.1.12 and Vite at 6.4.6. The Vite pin is explicit so dependency resolution cannot select a newer major that drops Node 20. The CLI and library runtime engine ranges remain unchanged. Both the full npm audit and the production-only audit reported zero vulnerabilities after the upgrade.

## Local verification

- Type checks, builds, and all 43 tests with coverage passed on Node 20.20.2, 22.24.0, and 24.22.1. The standard suite also passed on Node 24. The CLI child process is outside the coverage collector.
- All four tarballs installed together offline in a disposable directory. The standalone CLI help and shared-types, proxy, and legacy library entry points worked on all three Node versions. The CLI archive contains the shipped Git guide.
- Separate disposable CLI smoke checks verified that an adjacent directory's diff stayed outside the requested subtree and that a synthetic service credential could not be passed upstream under a different environment variable name.

## Production gates

- **FastAPI owners** need to verify real wire payloads, tier omission, reverse-proxy routing, authentication and failure semantics.
- **Sandbox owners** need to verify isolated discovery and startup, trusted tenant-aware server resolution, execution identity and schema binding, OS-level isolation, and cancellation outcomes.
- **IDE maintainers** need to verify live Cursor, Claude Code and Codex launch migration and SSE authorization. Windows ACL behavior and non-Linux Git race behavior were outside local Linux verification.

No external API contract changed. Local HTTP and SSE fixtures establish wrapper behavior. They do not establish production isolation or compatibility.

## Pre-launch hardening verification

The trusted-host and trusted-remote grants are in a separate launch policy. The wrapper now denies untrusted startup and discovery, even when an existing per-call sandbox endpoint is configured. Fixtures verified that missing or mismatched grants, a wrong executable digest, a symlink executable, and a changed pinned script never call the stdio transport's startup method or create the upstream marker. A matching grant created the same marker as a positive control. CLI fixtures covered a workspace-local grant and a changed environment sidecar.

All 43 prior tests and four new tests passed with coverage on Node 20, 22, and 24. The standard suite, type checks, build, and offline tarball checks also passed. The tarball check exercised packaged default launch denial. The proposed isolated-session contract is ready for owner review. Shared wire types and live services were unchanged.
