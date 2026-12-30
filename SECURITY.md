# Security Policy

## Reporting a Vulnerability

Because ShieldMCP is a security platform, please **do not** report security vulnerabilities through public GitHub issues.

Instead, use **GitHub Private Vulnerability Reporting** under the repository's **Security** tab (Security Advisories → Report a vulnerability).

Include:
- A clear description of the vulnerability and affected package/service (`mcp-proxy`, `cli`, `security-engine`, `sandbox-runner`, `ide-extension`, or `rules`).
- Minimal reproduction steps using **synthetic** payloads only.
- Impact assessment (e.g., fail-open bypass, sandbox escape, prompt injection bypass, secret leakage).

We aim to acknowledge reports within **48 hours** and provide a remediation timeline within **7 days**.

## Scope Note for Contributors & Benchmarks

All attack-corpus fixtures under `benchmarks/attack-corpus/` must remain strictly synthetic, non-destructive, and free of live credentials or external command-and-control endpoints.
