#!/usr/bin/env node
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { DEFAULT_INHERITED_ENV_VARS } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { authorizeEnvironmentFile, listenSse, PolicyClient, PolicyUnavailable, startProxy, inspectManifest, LaunchAuthorizationError, parseLaunchPolicy, UnknownMcpOutcome, type LaunchPolicy, type ProxyOptions, type Upstream } from "@shieldmcp/mcp-proxy";
import { exceedsTier, parseGuardConfig, type GuardConfig } from "@shieldmcp/shared-types";
import { CliError, harness, initialize, readManaged, serverName, upstreamEnvName } from "./client-config.js";
import { createCheckpoint, rollback } from "./git/index.js";
import { git, records, requireSafeDiffConfig } from "./git/process.js";

const usage = `ShieldMCP

  shieldmcp init --server ID [--client cursor|claude-code|codex] [--file PATH] [-- COMMAND ARGS...]
  shieldmcp wrap --server ID [--engine URL] [--sandbox URL] [--workspace DIR] -- COMMAND ARGS...
  shieldmcp wrap --server ID --sse URL [--listen-sse PORT --listen-token-env NAME]
  shieldmcp wrap --server ID --print-manifest -- COMMAND ARGS...
  shieldmcp scan-diff [--engine URL] [--sandbox URL] [--staged|--unstaged]
  shieldmcp rollback CHECKPOINT_ID [--yes]

Select a trusted policy with --config PATH or SHIELDMCP_CONFIG.
For wrap, select an external launch policy with --launch-policy PATH or SHIELDMCP_LAUNCH_POLICY.
Use --cwd DIR, --upstream-env-file PATH and repeat --pass-env NAME for stdio upstreams.
Use --sse-token-env NAME to pass an SSE bearer token from the environment.
Use --no-checkpoint to opt out of automatic Git checkpoints in wrap.
`;

const value = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const common = { config: value };
const service = { engine: value, sandbox: value };
const definitions = {
  init: { ...common, client: value, server: value, file: value },
  wrap: {
    ...common, ...service, server: value, workspace: value, cwd: value, "launch-policy": value, "pass-env": { ...value, multiple: true }, "upstream-env-file": value,
    sse: value, "listen-sse": value, "listen-token-env": value, "sse-token-env": value, "print-manifest": flag, "no-checkpoint": flag,
  },
  "scan-diff": { ...common, ...service, staged: flag, unstaged: flag },
  rollback: { ...common, yes: flag },
} satisfies Record<string, ParseArgsConfig["options"]>;

async function loadPolicy(cwd: string, selected?: string): Promise<GuardConfig> {
  const path = selected ?? process.env.SHIELDMCP_CONFIG;
  if (!path) throw new CliError("Select a trusted policy with --config or SHIELDMCP_CONFIG.");
  try {
    const source = await readManaged(resolve(cwd, path), true);
    if (source === undefined) throw new Error("Policy does not exist");
    return parseGuardConfig(source);
  } catch (cause) {
    if (cause instanceof CliError) throw cause;
    throw new CliError("Could not read a valid guard.config.yaml. Run shieldmcp init or use --config.");
  }
}

async function loadLaunchPolicy(workspace: string, selected?: string): Promise<LaunchPolicy> {
  const path = selected ?? process.env.SHIELDMCP_LAUNCH_POLICY;
  if (!path || !isAbsolute(path)) throw new CliError("Select an absolute --launch-policy path outside the workspace.");
  const normalized = resolve(path);
  if (inside(workspace, normalized)) throw new CliError("Launch policy must be located outside the workspace.");
  try {
    const source = await readManaged(normalized, true, true);
    if (source === undefined) throw new Error("Launch policy does not exist");
    return parseLaunchPolicy(source);
  } catch (cause) {
    if (cause instanceof CliError) throw cause;
    throw new CliError("Could not read a valid trusted launch policy.");
  }
}

function makePolicy(config: GuardConfig, engine?: string, sandbox?: string): PolicyClient {
  const base = engine ?? process.env.SHIELDMCP_ENGINE_URL ?? "http://127.0.0.1:8000";
  const runner = sandbox ?? process.env.SHIELDMCP_SANDBOX_URL;
  try {
    return new PolicyClient(base, config.mcp_firewall.timeout_ms, runner, process.env.SHIELDMCP_ENGINE_TOKEN, process.env.SHIELDMCP_SANDBOX_TOKEN);
  } catch {
    throw new CliError("Configure valid ShieldMCP service URLs and separate engine and sandbox credentials.");
  }
}

function envName(key: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new CliError("Invalid environment variable name.");
  return key;
}

async function upstreamEnvironment(policy: LaunchPolicy, serverId: string, file: string | undefined, names: string[], reserved: string[], credentials: Array<string | undefined>): Promise<Record<string, string>> {
  const env = new Map<string, string>();
  function add(name: string, value: string): void {
    const normalized = upstreamEnvName(name).toUpperCase();
    if (reserved.includes(normalized) || value.includes("\0") || (value && credentials.includes(value))) {
      throw new CliError("Reserved or invalid upstream environment value.");
    }
    env.set(name, value);
  }
  for (const name of names) {
    upstreamEnvName(name);
    const value = process.env[name];
    if (value === undefined) throw new CliError("A requested upstream environment variable is unavailable.");
    add(name, value);
  }
  const source = file === undefined ? undefined : await readManaged(file, true, true);
  authorizeEnvironmentFile(policy, serverId, file === undefined ? undefined : { path: file, source: source ?? "" });
  if (file !== undefined) {
    const data = JSON.parse(source ?? "null");
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new CliError("Invalid upstream environment file.");
    for (const [name, value] of Object.entries(data)) {
      if (typeof value !== "string") throw new CliError("Upstream environment values must be strings.");
      add(name, value);
    }
  }
  return Object.fromEntries(env);
}

async function gitRoot(cwd: string): Promise<string | undefined> {
  let directory = cwd;
  for (;;) {
    try {
      await lstat(join(directory, ".git"));
      return directory;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

async function upstreamDirectory(workspace: string, selected: string): Promise<string> {
  const path = await realpath(resolve(workspace, selected)).catch(() => undefined);
  if (!path || !(await stat(path)).isDirectory()) throw new CliError("Upstream working directory is unavailable.");
  if (!inside(workspace, path)) {
    throw new CliError("Upstream working directory must stay inside the selected workspace.");
  }
  return path;
}

function inside(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

function withCheckpoint(workspace: string, retention: number): ProxyOptions["aroundForward"] {
  let pending: Promise<unknown> = Promise.resolve();
  let uncertain = false;
  return (forward: () => Promise<CallToolResult>, signal: AbortSignal) => {
    const run = pending.then(async () => {
      signal.throwIfAborted();
      if (uncertain) throw new Error("A previous upstream call has an unknown outcome");
      const checkpoint = await createCheckpoint(workspace, retention);
      console.error(`Checkpoint ${checkpoint}`);
      signal.throwIfAborted();
      try {
        return await forward();
      } catch (error) {
        if (error instanceof UnknownMcpOutcome) uncertain = true;
        throw error;
      }
    });
    pending = run.catch(() => {});
    return run;
  };
}

async function serve(options: ProxyOptions, port?: number, accessToken?: string): Promise<void> {
  try {
    if (port === undefined) {
      const proxy = await startProxy(new StdioServerTransport(), options);
      const stop = () => { void proxy.close(); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      process.stdin.once("end", stop);
      process.stdin.once("close", stop);
      try {
        if (process.stdin.readableEnded || process.stdin.destroyed) stop();
        await proxy.closed;
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        process.stdin.off("end", stop);
        process.stdin.off("close", stop);
      }
      return;
    }
    const listener = await listenSse(port, options, accessToken ?? "");
    console.error(`ShieldMCP listening at ${listener.url}`);
    let stop: () => void = () => {};
    try {
      await new Promise<void>(resolveSignal => {
        stop = resolveSignal;
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      await listener.close();
    }
  } catch (cause) {
    if (cause instanceof LaunchAuthorizationError) throw new CliError(cause.message);
    throw new CliError("Could not start or run the MCP proxy. Verify the server, command, and policy.");
  }
}

async function scanDiff(cwd: string, config: GuardConfig, policy: PolicyClient, staged: boolean, unstaged: boolean): Promise<number> {
  if (staged && unstaged) throw new CliError("Choose either --staged or --unstaged.");
  const flags = ["--patch", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--submodule=short", "--ignore-submodules=dirty"];
  let portions: Buffer[];
  let skipped = 0;
  try {
    await requireSafeDiffConfig(cwd);
    const [diff, untracked] = await Promise.all([
      Promise.all([
        ...(!unstaged ? [git(cwd, ["diff", "--cached", ...flags, "--", "."])] : []),
        ...(!staged ? [git(cwd, ["diff", ...flags, "--", "."])] : []),
      ]),
      staged ? Buffer.alloc(0) : git(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]),
    ]);
    portions = diff;
    skipped = records(untracked).length;
  } catch {
    throw new CliError("Could not read the Git diff safely. Check Git configuration for external filters.");
  }
  if (skipped) {
    console.error(`Untracked paths outside diff coverage: ${skipped}. Stage them to include their content.`);
    if (config.mode === "strict") return 2;
  }
  const text = Buffer.concat(portions);
  if (!text.length) {
    console.log("No Git diff to scan.");
    return 0;
  }
  if (text.length > 4 * 1024 * 1024) throw new CliError("Git diff exceeds the 4 MiB scan limit.");
  let diff: string;
  try {
    diff = new TextDecoder("utf-8", { fatal: true }).decode(text);
  } catch {
    throw new CliError("Git diff must be valid UTF-8.");
  }
  let analysis;
  try {
    analysis = await policy.analyzeDiff({ diff });
  } catch (cause) {
    if (config.mode === "monitor" && cause instanceof PolicyUnavailable) {
      console.error("Security engine unavailable in monitor mode. Diff was not analyzed.");
      return 0;
    }
    console.error("BLOCK. Security engine unavailable or returned an invalid verdict.");
    return 2;
  }
  if (analysis.decision !== "BLOCK" && exceedsTier(analysis.tier, config.llm_routing.max_tier)) {
    console.error("BLOCK. Security engine exceeded the configured tier.");
    return 2;
  }
  console.log(`${analysis.decision} (${analysis.findings.length} findings)`);
  if (analysis.decision === "BLOCK") return 2;
  if (analysis.decision === "SANDBOX") {
    if (!config.sandbox.enabled) {
      console.error("Sandbox disabled.");
      return 2;
    }
    try {
      const response = await policy.runSandbox({ type: "diff", diff });
      if (response.status === "completed") {
        console.log("Sandbox completed.");
        return 0;
      }
    } catch {
      // Report only the failure category, without a service response or diff.
    }
    console.error("Sandbox unavailable or failed.");
    return 2;
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [action, ...args] = argv;
  if (!action || action === "--help" || (args.length === 1 && args[0] === "--help")) {
    console.log(usage);
    return 0;
  }
  const separator = args.indexOf("--");
  const command = separator < 0 ? [] : args.slice(separator + 1);
  const options = separator < 0 ? args : args.slice(0, separator);
  const cwd = await realpath(process.cwd());
  if (action === "init") {
    const { values } = parse(options, definitions.init);
    const position = await initialize({
      workspace: cwd,
      client: harness(values.client ?? "cursor"),
      server: serverName(values.server),
      policy: resolve(cwd, values.config ?? "guard.config.yaml"),
      file: values.file === undefined ? undefined : resolve(cwd, values.file),
      command,
      launcher: [await realpath(process.execPath), await realpath(process.argv[1])],
    });
    console.log(position === "unchanged" ? "Client entry already wrapped." : position === "backed-up"
      ? "Client config updated. A private backup was saved." : "Client configuration created.");
    return 0;
  }
  if (action === "wrap") {
    const { values } = parse(options, definitions.wrap);
    const server = serverName(values.server);
    if (Boolean(values.sse) === Boolean(command[0]) || (values["sse-token-env"] && !values.sse)) {
      throw new CliError("Specify either an SSE URL or a stdio command after --.");
    }
    if (values.sse && (values.cwd !== undefined || values["pass-env"]?.length || values["upstream-env-file"] !== undefined)) {
      throw new CliError("Upstream environment and working directory options are for stdio servers.");
    }
    const workspace = await realpath(resolve(cwd, values.workspace ?? ".")).catch(() => {
      throw new CliError("Workspace directory is unavailable.");
    });
    const config = await loadPolicy(cwd, values.config);
    const passEnv = (values["pass-env"] ?? []).map(envName);
    const tokenKey = values["sse-token-env"] ? envName(values["sse-token-env"]) : undefined;
    const listenerKey = values["listen-token-env"] === undefined ? undefined : envName(values["listen-token-env"]);
    const port = values["listen-sse"];
    if (listenerKey && DEFAULT_INHERITED_ENV_VARS.includes(listenerKey.toUpperCase())) {
      throw new CliError("The downstream SSE token cannot use a variable inherited by stdio upstreams.");
    }
    if (values["print-manifest"] && (port !== undefined || listenerKey !== undefined)) {
      throw new CliError("Manifest discovery does not start a downstream SSE listener.");
    }
    const token = tokenKey === undefined ? undefined : process.env[tokenKey];
    if (tokenKey && !token) throw new CliError("The requested SSE bearer token is unavailable.");
    const accessToken = listenerKey === undefined ? undefined : process.env[listenerKey];
    const controlTokens = [process.env.SHIELDMCP_ENGINE_TOKEN, process.env.SHIELDMCP_SANDBOX_TOKEN];
    const upstreamCwd = values.sse ? undefined : await upstreamDirectory(workspace, values.cwd ?? ".");
    const repository = await gitRoot(workspace);
    const launchPolicy = await loadLaunchPolicy(repository ?? workspace, values["launch-policy"]);
    const upstream: Upstream = values.sse ? {
      type: "sse", url: values.sse, headers: token ? { authorization: `Bearer ${token}` } : undefined,
    } : {
      type: "stdio", command: command[0], args: command.slice(1), cwd: upstreamCwd,
      env: await upstreamEnvironment(
        launchPolicy,
        server,
        values["upstream-env-file"] === undefined ? undefined : resolve(cwd, values["upstream-env-file"]),
        passEnv,
        listenerKey === undefined ? [] : [listenerKey.toUpperCase()],
        [accessToken, ...controlTokens],
      ),
    };
    if (values["print-manifest"]) {
      try {
        console.log(JSON.stringify(await inspectManifest(config, server, upstream, launchPolicy), null, 2));
      } catch (cause) {
        if (cause instanceof LaunchAuthorizationError) throw new CliError(cause.message);
        throw new CliError("Could not discover a manifest for the allowlisted server.");
      }
      return 0;
    }
    if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) > 65535)) throw new CliError("Invalid SSE port.");
    if ((port === undefined) !== (listenerKey === undefined)) {
      throw new CliError("--listen-sse and --listen-token-env must be used together.");
    }
    if (port !== undefined && !accessToken) throw new CliError("The downstream SSE bearer token is unavailable.");
    if ((accessToken && [token, ...controlTokens].includes(accessToken)) || (token && controlTokens.includes(token))) {
      throw new CliError("Use separate SSE and service bearer credentials.");
    }
    if (repository && repository !== workspace && !values["no-checkpoint"]) {
      throw new CliError("Checkpointing requires --workspace to select the repository root.");
    }
    await serve({
      serverId: server,
      config,
      upstream,
      launchPolicy,
      policy: makePolicy(config, values.engine, values.sandbox),
      aroundForward: !values["no-checkpoint"] && repository
        ? withCheckpoint(workspace, config.rollback.retention_checkpoints) : undefined,
      onMonitorFailure: () => console.error("Security engine unavailable in monitor mode."),
    }, port === undefined ? undefined : Number(port), accessToken);
    return 0;
  }
  if (separator !== -1) throw new CliError("This command does not accept an upstream command.");
  if (action === "scan-diff") {
    const { values } = parse(options, definitions["scan-diff"]);
    const config = await loadPolicy(cwd, values.config);
    return scanDiff(cwd, config, makePolicy(config, values.engine, values.sandbox), values.staged ?? false, values.unstaged ?? false);
  }
  if (action === "rollback") {
    const { values, positionals } = parse(options, definitions.rollback, true);
    const [id] = positionals;
    if (positionals.length !== 1 || !/^\d{13}-[a-f0-9]{32}$/.test(id)) throw new CliError("Supply a valid checkpoint ID.");
    const config = await loadPolicy(cwd, values.config);
    let confirmed = values.yes === true;
    if (!confirmed && process.stdin.isTTY && process.stderr.isTTY) {
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      try {
        confirmed = await prompt.question("Rollback replaces working files and the Git index. Type yes to proceed: ") === "yes";
      } finally {
        prompt.close();
      }
    }
    if (!confirmed) throw new CliError("Rollback requires confirmation. Type yes when prompted or pass --yes.");
    try {
      const recovery = await rollback(cwd, id, config.rollback.retention_checkpoints, confirmed);
      console.log(`Rollback complete. Recovery checkpoint ${recovery}`);
    } catch (error) {
      if (error instanceof Error && /^Rollback (?:stopped|applied)\./.test(error.message)) throw new CliError(error.message);
      throw new CliError("Could not roll back this checkpoint. Check the ID, branch, HEAD, and repository state.");
    }
    return 0;
  }
  throw new CliError("Unknown command. See shieldmcp --help.");
}

function parse<T extends ParseArgsConfig["options"]>(args: string[], options: T, allowPositionals = false) {
  try {
    return parseArgs({ args, options, allowPositionals, strict: true });
  } catch {
    throw new CliError("Invalid command options. See shieldmcp --help.");
  }
}

main(process.argv.slice(2)).then(code => {
  process.exitCode = code;
}).catch(error => {
  console.error(error instanceof CliError || error instanceof LaunchAuthorizationError ? error.message : "ShieldMCP could not complete the operation.");
  process.exitCode = 1;
});
