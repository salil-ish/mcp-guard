#!/usr/bin/env node
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { listenSse, PolicyClient, startProxy, inspectManifest, type ProxyOptions, type Upstream } from "@shieldmcp/mcp-proxy";
import { parseGuardConfig, type GuardConfig } from "@shieldmcp/shared-types";
import { CliError, harness, initialize, serverName } from "./client-config.js";
import { createCheckpoint, rollback } from "./git/index.js";
import { git } from "./git/process.js";

const usage = `ShieldMCP

  shieldmcp init --server ID [--client cursor|claude-code|codex] [--file PATH] [-- COMMAND ARGS...]
  shieldmcp wrap --server ID [--engine URL] [--sandbox URL] [--workspace DIR] -- COMMAND ARGS...
  shieldmcp wrap --server ID --sse URL [--listen-sse PORT]
  shieldmcp wrap --server ID --print-manifest -- COMMAND ARGS...
  shieldmcp scan-diff [--engine URL] [--sandbox URL] [--staged|--unstaged]
  shieldmcp rollback CHECKPOINT_ID [--yes]

Use --config PATH to select a policy file (default guard.config.yaml).
Use --cwd DIR and repeat --pass-env NAME to configure a stdio upstream.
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
    ...common, ...service, server: value, workspace: value, cwd: value, "pass-env": { ...value, multiple: true },
    sse: value, "listen-sse": value, "sse-token-env": value, "print-manifest": flag, "no-checkpoint": flag,
  },
  "scan-diff": { ...common, ...service, staged: flag, unstaged: flag },
  rollback: { ...common, yes: flag },
} satisfies Record<string, ParseArgsConfig["options"]>;

async function loadPolicy(path: string): Promise<GuardConfig> {
  try {
    return parseGuardConfig(await readFile(path, "utf8"));
  } catch {
    throw new CliError("Could not read a valid guard.config.yaml. Run shieldmcp init or use --config.");
  }
}

function makePolicy(config: GuardConfig, engine?: string, sandbox?: string): PolicyClient {
  const base = engine ?? process.env.SHIELDMCP_ENGINE_URL ?? "http://127.0.0.1:8000";
  const runner = sandbox ?? process.env.SHIELDMCP_SANDBOX_URL;
  try {
    return new PolicyClient(base, config.mcp_firewall.timeout_ms, runner, process.env.SHIELDMCP_ENGINE_TOKEN);
  } catch {
    throw new CliError("Invalid ShieldMCP engine or sandbox service URL.");
  }
}

function envName(key: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new CliError("Invalid environment variable name.");
  return key;
}

async function gitWorkspace(cwd: string): Promise<boolean> {
  let directory = cwd;
  for (;;) {
    try {
      await lstat(join(directory, ".git"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

function withCheckpoint(workspace: string, retention: number): ProxyOptions["aroundForward"] {
  let pending: Promise<unknown> = Promise.resolve();
  return (forward: () => Promise<CallToolResult>, signal: AbortSignal) => {
    const run = pending.then(async () => {
      signal.throwIfAborted();
      const checkpoint = await createCheckpoint(workspace, retention);
      console.error(`Checkpoint ${checkpoint}`);
      signal.throwIfAborted();
      return forward();
    });
    pending = run.catch(() => {});
    return run;
  };
}

async function serve(options: ProxyOptions, port?: number): Promise<void> {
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
    const listener = await listenSse(port, options);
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
  } catch {
    throw new CliError("Could not start or run the MCP proxy. Verify the server, command, and policy.");
  }
}

async function scanDiff(cwd: string, config: GuardConfig, policy: PolicyClient, staged: boolean, unstaged: boolean): Promise<number> {
  if (staged && unstaged) throw new CliError("Choose either --staged or --unstaged.");
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color", "--submodule=short"];
  let portions: Buffer[];
  try {
    portions = await Promise.all([
      ...(!unstaged ? [git(cwd, ["diff", "--cached", ...flags, "--"])] : []),
      ...(!staged ? [git(cwd, ["diff", ...flags, "--"])] : []),
    ]);
  } catch {
    throw new CliError("Could not read the Git diff.");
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
  } catch {
    if (config.mode === "monitor") {
      console.error("Security engine unavailable in monitor mode. Diff was not analyzed.");
      return 0;
    }
    console.error("BLOCK. Security engine unavailable or returned an invalid verdict.");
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
    });
    console.log(position === "unchanged" ? "Client entry already wrapped." : position === "backed-up"
      ? "Client config updated. A private .bak file is beside it." : "Client configuration created.");
    return 0;
  }
  if (action === "wrap") {
    const { values } = parse(options, definitions.wrap);
    const server = serverName(values.server);
    if (Boolean(values.sse) === Boolean(command[0]) || (values["sse-token-env"] && !values.sse)) {
      throw new CliError("Specify either an SSE URL or a stdio command after --.");
    }
    if (values.sse && (values.cwd !== undefined || values["pass-env"]?.length)) {
      throw new CliError("--cwd and --pass-env are for stdio servers.");
    }
    const workspace = await realpath(resolve(cwd, values.workspace ?? ".")).catch(() => {
      throw new CliError("Workspace directory is unavailable.");
    });
    const config = await loadPolicy(resolve(workspace, values.config ?? "guard.config.yaml"));
    const passEnv = (values["pass-env"] ?? []).map(envName);
    const tokenKey = values["sse-token-env"] ? envName(values["sse-token-env"]) : undefined;
    const token = tokenKey === undefined ? undefined : process.env[tokenKey];
    if (tokenKey && !token) throw new CliError("The requested SSE bearer token is unavailable.");
    const upstream: Upstream = values.sse ? {
      type: "sse", url: values.sse, headers: token ? { authorization: `Bearer ${token}` } : undefined,
    } : {
      type: "stdio", command: command[0], args: command.slice(1), cwd: resolve(workspace, values.cwd ?? "."),
      env: Object.fromEntries(passEnv.flatMap(key => {
        const data = process.env[key];
        return data === undefined ? [] : [[key, data]];
      })),
    };
    if (values["print-manifest"]) {
      try {
        console.log(JSON.stringify(await inspectManifest(config, server, upstream), null, 2));
      } catch {
        throw new CliError("Could not discover a manifest for the allowlisted server.");
      }
      return 0;
    }
    const port = values["listen-sse"];
    if (port !== undefined && (!/^\d{1,5}$/.test(port) || Number(port) > 65535)) throw new CliError("Invalid SSE port.");
    await serve({
      serverId: server,
      config,
      upstream,
      policy: makePolicy(config, values.engine, values.sandbox),
      aroundForward: !values["no-checkpoint"] && await gitWorkspace(workspace)
        ? withCheckpoint(workspace, config.rollback.retention_checkpoints) : undefined,
      onMonitorFailure: () => console.error("Security engine unavailable in monitor mode."),
    }, port === undefined ? undefined : Number(port));
    return 0;
  }
  if (separator !== -1) throw new CliError("This command does not accept an upstream command.");
  if (action === "scan-diff") {
    const { values } = parse(options, definitions["scan-diff"]);
    const config = await loadPolicy(resolve(cwd, values.config ?? "guard.config.yaml"));
    return scanDiff(cwd, config, makePolicy(config, values.engine, values.sandbox), values.staged ?? false, values.unstaged ?? false);
  }
  if (action === "rollback") {
    const { values, positionals } = parse(options, definitions.rollback, true);
    const [id] = positionals;
    if (positionals.length !== 1 || !/^\d{13}-[a-f0-9]{32}$/.test(id)) throw new CliError("Supply a valid checkpoint ID.");
    const config = await loadPolicy(resolve(cwd, values.config ?? "guard.config.yaml"));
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
  console.error(error instanceof CliError ? error.message : "ShieldMCP could not complete the operation.");
  process.exitCode = 1;
});
