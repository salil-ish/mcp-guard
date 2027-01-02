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

Push a tag to cut a release:

```bash
npm version patch   # or minor / major
git push --follow-tags
```

The tag must match `package.json` (for example, `v0.1.0`) and point to a commit on `main`. On a tag push, the release workflow:

1. runs the full checks on the tagged commit,
2. verifies the tag is on `main` and matches `package.json`,
3. publishes `@salil-ish/mcp-guard` to GitHub Packages, and
4. creates a GitHub Release with the npm tarball attached.

You can also run a build-only smoke test manually (Actions → Release → Run workflow). It packages the current commit and uploads the tarball as an artifact, but does not publish or create a release.

The registry publish runs before the GitHub Release, and both steps skip work that already exists, so re-running a release after a partial failure completes the missing side. Treat release tags as immutable: the workflow checks the tag SHA before each write, but a tag moved in the same instant as a write is outside the workflow's control. Add a repository ruleset that blocks tag updates to close that window.

## Usage

```ts
import { Guard } from "@salil-ish/mcp-guard";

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

- **CI** — `.github/workflows/ci.yml` runs on every push to `main` and every pull request: `npm ci`, type-check, build, and the test suite with coverage on Node 20, 22, and 24.
- **Release** — `.github/workflows/release.yml` runs on a `v*` tag push. The read-only build job runs the checks, verifies the tag is on `main` and matches `package.json`, and packs the tarball. Separate jobs then publish the tarball to GitHub Packages and create a GitHub Release. Manual dispatch runs the build and packaging only (a smoke test); it never publishes.
- **Package** — the package is published to GitHub Packages as `@salil-ish/mcp-guard`. The unscoped `mcp-guard` name is already taken on npm, so the scoped name is used. To install, point the `@salil-ish` scope at GitHub Packages and authenticate with a token:
  ```
  @salil-ish:registry=https://npm.pkg.github.com/
  //npm.pkg.github.com/:_authToken=${NPM_TOKEN}
  ```
- **PR review** — CodeRabbit reviews pull requests. Install the CodeRabbit GitHub App (<https://github.com/apps/coderabbitai>), select this repository, and review `.coderabbit.yaml` to tune the profile and file filters.

Dependabot keeps npm and GitHub Actions dependencies current.

## ShieldMCP Track A

The `packages/` npm workspaces add shared policy contracts, an MCP tool proxy, and a developer CLI alongside the original `Guard` library.

- [Shared contracts and policy](packages/shared-types/README.md)
- [MCP proxy and manifest pinning](packages/mcp-proxy/README.md)
- [CLI setup and packaging](packages/cli/README.md)
- [Git checkpoints and rollback](packages/cli/src/git/README.md)

The service contracts are proposed until the Security Engine and sandbox runner are integrated. Track A tests run against local fixtures.

## Roadmap

- [ ] MCP proxy mode (wrap any MCP server)
- [ ] Per-tool allowlists
- [ ] LLM-based classifier alongside heuristics
- [ ] Dashboard showing blocked attacks

## Contributing

PRs welcome! See the PR template: each change should state which attack vector it addresses and include tests. CI runs the attack test suite on every push.

## License

MIT
