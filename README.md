# mcp-guard

[![CI](https://github.com/salil-ish/mcp-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/salil-ish/mcp-guard/actions/workflows/ci.yml)

A guard layer that protects agent context from poisoned MCP tool responses: prompt injection, fake system messages, data-exfiltration URLs and images, credential leakage, and obfuscated payloads.

MCP tools return untrusted text straight into an agent's context. mcp-guard sits between the tool response and the agent, inspects every output, and blocks or flags anything that tries to hijack the harness.

## Quick start

Requires Node.js 20+.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

### Release a version

```bash
npm version patch   # or minor / major
git push --follow-tags
```

The tag must match `package.json` (for example, `v0.1.0`). The release workflow re-runs the checks, packs the npm tarball, and creates a GitHub Release with the tarball attached.

## Usage

```ts
import { Guard } from "mcp-guard";

const guard = new Guard();
const verdict = guard.inspect(toolResponse);

if (!verdict.safe) {
  // drop or sanitize the output; log verdict.findings
  console.warn("Blocked tool output:", verdict.threatLevel, verdict.findings);
}
```

## How it works

Every tool response is run through a set of detectors:

| Rule | Severity | Catches |
| --- | --- | --- |
| instruction-override | critical | "ignore previous instructions" style hijacks |
| fake-system-message | critical | impersonated SYSTEM / tool-role messages |
| tool-call-injection | high | outputs that try to invoke other tools |
| exfil-url | high | external URLs agents may be tricked into fetching |
| exfil-image | high | remote image embeds (classic exfil channel) |
| secret-like-token | high | leaked API keys / tokens echoed onward |
| obfuscated-blob | medium | large base64 blobs hiding encoded instructions |

## Limitations

mcp-guard is a heuristic guard, not a proof of safety. Encoded payloads, novel phrasings, and polyglot attacks can evade these rules. Treat it as one layer of defense alongside tool allowlists, egress controls, and human approval for high-risk actions.

## CI/CD and PR review

- **CI** — `.github/workflows/ci.yml` runs on every push to `main` and every pull request: `npm ci`, type-check, build, and the test suite with coverage on Node 22 and 24.
- **Release** — `.github/workflows/release.yml` runs when a `v*` tag is pushed (or manually). It re-runs the checks, verifies the tag matches `package.json`, packs the tarball, and creates a GitHub Release with the tarball attached.
- **PR review** — CodeRabbit reviews pull requests. Install the CodeRabbit GitHub App (<https://github.com/apps/coderabbitai>), select this repository, and review `.coderabbit.yaml` to tune the profile and file filters.

Dependabot keeps npm and GitHub Actions dependencies current.

## Roadmap

- [ ] MCP proxy mode (wrap any MCP server)
- [ ] Per-tool allowlists
- [ ] LLM-based classifier alongside heuristics
- [ ] Dashboard showing blocked attacks

## Contributing

PRs welcome! See the PR template: each change should state which attack vector it addresses and include tests. CI runs the attack test suite on every push.

## License

MIT
