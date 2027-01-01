# ShieldMCP CLI

ShieldMCP proxies MCP tool discovery and calls for Cursor, Claude Code, and Codex. Use Node 20.3 or newer. Local checkpoints require Git and a supported Unix worktree.

## Set up a project

1. Install the built package and make the `shieldmcp` executable available in the client's PATH.
2. From the project root, run `shieldmcp init --server my-server` to wrap a Cursor stdio entry. Use `--client claude-code` for `.mcp.json` or `--client codex` for `.codex/config.toml`. Pass `-- COMMAND ARGS...` to add a new entry instead. `--file PATH` lets you select a different config file for that client.
3. Review the policy and explicitly allow the server ID. A new policy created by `init` allows the selected server and starts with an empty manifest. If the policy already exists, add the server to `mcp_firewall.allowed_servers` yourself.
4. With a trusted server, run `shieldmcp wrap --server my-server --print-manifest -- COMMAND ARGS...`. Review the discovered tool descriptors at their source, then copy the emitted entries into `mcp_firewall.manifest`. Manifest output lists hashes and names. It omits descriptions and arguments.
5. Configure `SHIELDMCP_ENGINE_URL` in the launching environment or pass `--engine URL` to `wrap`. The default is `http://127.0.0.1:8000`. If the engine expects bearer authentication, supply `SHIELDMCP_ENGINE_TOKEN` to the wrapper environment. For SANDBOX, enable `sandbox.enabled` and set `SHIELDMCP_SANDBOX_URL` or `--sandbox URL`.
6. Reload the client. Follow its normal project trust and server approval flow.

`init` wraps one stdio entry and retains other settings. Existing config is saved in a private `.shieldmcp-*.bak` sibling before replacement. Codex TOML is reserialized, so formatting and comments are preserved in the backup. Generated entries use the project and policy's absolute paths. Remote MCP entries and managed or plugin configuration require manual setup. Cursor uses `.cursor/mcp.json`. The other project formats are described in the client guides. [Claude Code MCP guide](https://code.claude.com/docs/en/mcp#project-scope) · [Codex MCP guide](https://developers.openai.com/codex/mcp)

## Commands

| Command | Behavior |
| --- | --- |
| `shieldmcp wrap --server my-server -- command arg` | Runs a stdio MCP endpoint under the proxy. The SDK passes arguments directly. |
| `shieldmcp wrap --server my-server --sse URL` | Proxies an upstream legacy SSE server. Use `--sse-token-env NAME` for a bearer token and `--listen-sse PORT` for loopback SSE downstream, or omit the latter for stdio. |
| `shieldmcp scan-diff` | Sends staged and unstaged tracked Git hunks to the engine. Use `--staged` or `--unstaged` for one view. Diffs up to 4 MiB are supported. A SANDBOX verdict sends that diff to the configured runner. |
| `shieldmcp rollback CHECKPOINT_ID` | Restores a hidden checkpoint after typing `yes` at the prompt or supplying `--yes`. Reports the recovery checkpoint ID. |

All commands accept `--config PATH`. `wrap` accepts `--workspace DIR` for the working project, `--cwd DIR` for the upstream working directory, and repeated `--pass-env NAME` flags to pass specific variables to the upstream. In a Git worktree, `wrap` creates a checkpoint before each direct ALLOW and prints the ID to stderr. Calls with checkpointing enabled are serialized within that wrapper. `--no-checkpoint` opts out. Git checkpoints are described in [the Git module notes](src/git/README.md).

The proxy gates MCP calls made through the configured connection. Native host shell commands, direct filesystem edits, other MCP connections, and the upstream's startup code execute outside it. Launching a server is a trust decision. The decision engine receives tool arguments and Git diffs. The configured sandbox service is responsible for isolation.

`scan-diff` returns exit code 2 for policy denial or a failed sandbox run and exit code 1 for setup, input, or Git errors. It returns 0 for an allowed or successfully sandboxed scan, an empty diff, or an engine outage explicitly reported in monitor mode.

## Build and distribution

From a repo checkout, run `npm ci`, `npm run typecheck`, `npm run build`, and `npm test`. Preview the executable with `node packages/cli/dist/shieldmcp.js --help`.

`npm pack -w shieldmcp --pack-destination /tmp` builds a standalone CLI tarball. It bundles the internal workspaces and declares external runtime dependencies. Install the tarball in a disposable directory to test its CLI. The existing release workflow continues to package the MVP library. Coordinate npm package ownership and future release configuration with `@yajas360` before publishing. `npx shieldmcp` becomes available after a release to the public npm registry.
