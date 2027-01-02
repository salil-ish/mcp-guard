# ShieldMCP CLI

Use Node 20.3 or newer. Local checkpoints require Git and a supported Unix worktree.

1. Install the packaged CLI into a trusted environment and start it from a trusted IDE profile.
2. Run `shieldmcp init --server my-server --client cursor` to migrate an existing stdio entry, or supply the upstream executable and arguments after `--`. Cursor, Claude Code and Codex are supported. The default init template is `guard.config.yaml` and initially contains an empty manifest.
3. Review the tool policy and create a separately managed launch policy. Use `shieldmcp wrap --config /trusted/guard.config.yaml --launch-policy /trusted/launch.yaml --server my-server --print-manifest -- /absolute/executable ARGS...` to discover descriptor hashes. This starts the approved upstream. Review the descriptors and put the approved hashes in the tool policy before serving tools.
4. Use `--engine URL` or `SHIELDMCP_ENGINE_URL` to select a policy base URL, which defaults to `http://127.0.0.1:8000`. Set `SHIELDMCP_ENGINE_TOKEN` in the trusted launch environment if required. To enable sandbox routing, set `sandbox.enabled`, choose `--sandbox URL` or `SHIELDMCP_SANDBOX_URL`, and set the separate `SHIELDMCP_SANDBOX_TOKEN` when required. A base such as `https://policy.example/team` sends diff requests to `/team/v1/analyze/diff`. Query strings, fragments, encoded path separators and dot segments are refused.
5. Reload the IDE and follow its project trust and server approval flow.

`init` changes one stdio entry and keeps a private backup of the original configuration. Use `--file PATH` to select an alternate client configuration. Codex TOML is reserialized, and the backup retains comments and original formatting. Add the server ID to `mcp_firewall.allowed_servers` yourself when using an existing policy. [Claude Code MCP guide](https://code.claude.com/docs/en/mcp#project-scope) · [Codex MCP guide](https://developers.openai.com/codex/mcp)

| Command | Behavior |
| --- | --- |
| `shieldmcp wrap --config PATH --server ID -- COMMAND ARGS...` | Serves MCP over stdio. Use `--workspace DIR` to select the project and `--cwd DIR` for a working directory inside it. Checkpointing requires the Git repository root. |
| `shieldmcp wrap --config PATH --server ID --sse URL` | Connects to a legacy SSE upstream. Use `--sse-token-env NAME` for its bearer credential. For downstream legacy SSE use both `--listen-sse PORT` and `--listen-token-env NAME` with a distinct randomly generated credential. |
| `shieldmcp scan-diff --config PATH` | Scans tracked changes under the launch directory. Use `--staged` or `--unstaged` to select one view. When scanning unstaged changes it reports how many nonignored paths lack coverage. Strict mode refuses an incomplete scan until those paths are staged or ignored. Diffs are limited to 4 MiB. Staged gitlink changes remain visible. Dirty submodule worktrees, external filters and partial clones are outside diff coverage. |
| `shieldmcp rollback --config PATH CHECKPOINT_ID [--yes]` | Restores a checkpoint after explicit confirmation and preserves a recovery checkpoint. |

## Trusted launch and environment

Supply an explicit policy path for runtime commands with `--config` or `SHIELDMCP_CONFIG`. Relative CLI paths resolve from the wrapper's launch directory. On Unix the policy is opened as a bounded, single-link regular file, without symlinks, under owner-controlled directories. Group- or other-writable paths are refused apart from administrator-controlled sticky directories. On Windows, configure access with OS ACLs. Place policies and IDE launch entries outside workspaces that untrusted users can edit. An explicitly selected workspace policy inherits the trust of that workspace. The executable, dependency installation, launch environment, Git configuration and service destinations are also trusted inputs.

`wrap` requires an absolute `--launch-policy` path or `SHIELDMCP_LAUNCH_POLICY`. Keep the file outside the workspace and its enclosing Git worktree. On Unix the launch policy must also be private. A server in `allowed_servers` still needs a grant. `init` creates client configuration without exercising launch authority. Add the flag to the reviewed IDE wrapper command before the `--` separator, or set the variable in the trusted launcher. Previously wrapped entries using a bare command such as `node` must use the canonical absolute executable path.

```yaml
version: 1
servers:
  my-server:
    trust: trusted_host
    executable:
      path: /opt/mcp/bin/server
      sha256: "<replace with the executable's SHA-256>"
    args: []
    cwd: /home/operator/projects/workspace
    env_names: []
  reviewed-remote:
    trust: trusted_remote
    url: https://mcp.example/sse
  untrusted-server:
    trust: sandbox_required
```

Derive hashes from independently reviewed bytes. For interpreted servers, use an `artifacts` list of canonical `path` and `sha256` pairs to pin scripts or manifests. Keep those files and their dependencies under trusted control. Review exact arguments, cwd, and explicitly passed environment names. A private file selected by `--upstream-env-file` also requires an `environment_file` path and SHA-256 in the host grant. This applies to sidecars produced by `init`. Reapprove changes to approved bytes. Credentials intended to rotate can be passed by name from the trusted launcher.

Untrusted servers require a verified isolated runner for startup, discovery, execution, and termination. This build denies their startup, even when `sandbox.enabled` and a legacy runner URL are configured. A trusted remote grant does not establish isolation. [Proposed runner contract](../../TRACK_A_SANDBOX_SESSION_CONTRACT.md)

`init` records the resolved Node and installed CLI paths. It moves literal upstream environment variables into a private sidecar and removes the upstream's environment and working directory from the wrapper entry. Protected Git metadata is used when available, otherwise the files go under the user's private ShieldMCP configuration directory. Use `--upstream-env-file PATH` for a private JSON object of literal string values and repeat `--pass-env NAME` for specific variables supplied by the trusted launcher. If an IDE interpolated variables in the original entry, resolve them in that launcher and pass the names explicitly. The SDK still supplies a small set of OS defaults to stdio servers. ShieldMCP control variables and downstream listener credentials cannot be explicitly passed through. Older entries generated by ShieldMCP should be reinitialized from the original upstream entry to migrate them. Reinitialize if the installed CLI or Node moves.

The wrapper and a stdio upstream may run under the same user. File ownership and environment separation reduce accidental sharing. The working-directory check resolves symlinks and confines the launch directory. The upstream's actual file and process access remains governed by the OS. A process with equivalent OS privileges may still read or change files, influence launch or Git configuration, reach local services, or bypass the wrapper entirely. Use an OS isolation boundary and an independently managed policy and launcher when the upstream or workspace is untrusted. The configured runner must separately resolve server identity and enforce isolation. Local fixtures verify routing and result handling.

## Checkpoint recovery

Within a checkpointing wrapper, direct calls are serialized. A checkpoint is saved before dispatch and its ID is written to stderr. A checkpoint failure or rejected revalidation stops that call before dispatch, and a later call may retry the checkpoint. A terminal reply rejected by output inspection leaves the checkpoint usable without freezing the queue. A timeout, cancellation or transport failure after attempted dispatch freezes further direct forwarding in that wrapper. Verify that upstream work is quiescent and inspect the worktree and recorded checkpoint before restarting. Use `--no-checkpoint` to disable automatic checkpointing. Storage, retention and rollback limits are in [the Git module notes](src/git/README.md).

Git rollback restores eligible local worktree files and index data. External actions, including remote writes, sent messages, disclosed credentials, and irreversible commands, require separate recovery or prevention.

`scan-diff` exits with code 2 for policy denial, a rejected verdict, or a failed sandbox run, and code 1 for setup, input, or Git errors. It exits with code 0 for an allow decision, a successful sandbox response, an empty diff, or an explicitly reported monitor fallback on a connection-establishment failure.

## Build and distribution

From the checkout, run `npm ci`, `npm run typecheck`, `npm run build`, and `npm test`. Use `npm pack -w shieldmcp --pack-destination /tmp` to build the standalone CLI tarball. Install it in a disposable directory and run `shieldmcp --help` to verify the installation. The existing release workflow packages the scoped MVP library. Coordinate CLI package ownership and release configuration with `@yajas360` before publishing.
