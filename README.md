# mcp-guard

[![CI](https://github.com/salil-ish/mcp-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/salil-ish/mcp-guard/actions/workflows/ci.yml)

A guard layer that protects agent context from poisoned MCP tool responses: prompt injection, fake system messages, data-exfiltration URLs and images, credential leakage, and obfuscated payloads.

MCP tools return untrusted text straight into an agent's context. mcp-guard sits between the tool response and the agent, inspects every output, and blocks or flags anything that tries to hijack the harness.

## Quick start

```bash
npm install
npm test
```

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

## Roadmap

- [ ] MCP proxy mode (wrap any MCP server)
- [ ] Per-tool allowlists
- [ ] LLM-based classifier alongside heuristics
- [ ] Dashboard showing blocked attacks

## Contributing

PRs welcome! See the PR template: each change should state which attack vector it addresses and include tests. CI runs the attack test suite on every push.

## License

MIT
