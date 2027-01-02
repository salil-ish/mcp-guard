import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, parse as parsePath, relative, sep } from "node:path";
import { parse, stringify, type TomlPrimitive } from "smol-toml";
import { parseDocument } from "yaml";
import { parseGuardConfig } from "@shieldmcp/shared-types";

const clients = {
  cursor: { file: ".cursor/mcp.json", table: "mcpServers" },
  "claude-code": { file: ".mcp.json", table: "mcpServers" },
  codex: { file: ".codex/config.toml", table: "mcp_servers" },
} as const;

export type Harness = keyof typeof clients;

export class CliError extends Error {}

export function harness(value: string): Harness {
  if (!Object.hasOwn(clients, value)) throw new CliError("Choose cursor, claude-code, or codex.");
  return value as Harness;
}

export function serverName(value: string | undefined): string {
  if (!value || !/^[A-Za-z0-9_-]{1,128}$/.test(value) || ["__proto__", "prototype", "constructor"].includes(value)) {
    throw new CliError("Supply --server with a server ID using letters, digits, underscores, or hyphens.");
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError("The client configuration has an unsupported structure.");
  }
  return value as Record<string, unknown>;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

export function mergeClientConfig(input: string | undefined, client: Harness, server: string, config: string, workspace: string, command: string[], environment: {
  path: string;
  values?: Record<string, string>;
}, launcher = ["shieldmcp"]): string | undefined {
  const descriptor = clients[client];
  const isToml = client === "codex";
  let document: Record<string, unknown>;
  try {
    if (input !== undefined && !isToml && parseDocument(input, { uniqueKeys: true }).errors.length) {
      throw new Error("Invalid JSON mapping");
    }
    document = input === undefined ? {} : object(isToml ? parse(input, { integersAsBigInt: "asNeeded" }) : JSON.parse(input));
  } catch {
    throw new CliError("Could not parse the existing client configuration.");
  }
  const servers = document[descriptor.table] === undefined ? {} : object(document[descriptor.table]);
  const entry = Object.hasOwn(servers, server) ? object(servers[server]) : undefined;
  const existingArgs = entry?.args ?? [];
  if (!strings(existingArgs)) throw new CliError("The existing MCP arguments must be strings.");
  if (entry?.command === launcher[0] && launcher.slice(1).every((arg, index) => existingArgs[index] === arg)
      && existingArgs[launcher.length - 1] === "wrap" && command.length === 0) return undefined;
  if (entry?.command === "shieldmcp" && existingArgs[0] === "wrap") {
    throw new CliError("Restore the original upstream entry before reinitializing this older ShieldMCP wrapper.");
  }
  if (entry && command.length) throw new CliError("The server ID is already in use. Omit the command to wrap that entry.");
  if (entry && (typeof entry.command !== "string" || !entry.command || entry.url !== undefined || (entry.type !== undefined && entry.type !== "stdio"))) {
    throw new CliError("Automatic wrapping supports existing stdio entries. Configure SSE with shieldmcp wrap --sse.");
  }
  const original = entry ? [entry.command as string, ...existingArgs] : command;
  if (!original[0]) throw new CliError("Supply an existing server ID or a command after --.");

  const argList = [...launcher.slice(1), "wrap", "--config", config, "--workspace", workspace, "--server", server];
  const literals = Object.entries(entry?.env === undefined ? {} : object(entry.env));
  const keys = new Set<string>();
  if (Array.isArray(entry?.env_vars)) {
    for (const item of entry.env_vars) {
      const key = typeof item === "string" ? item : object(item).name;
      if (typeof key !== "string") throw new CliError("Invalid MCP environment variable name.");
      keys.add(key);
    }
  }
  for (const key of [...keys, ...literals.map(([key]) => key)]) upstreamEnvName(key);
  if (literals.length) {
    environment.values = {};
    for (const [key, value] of literals) {
      if (typeof value !== "string" || value.includes("\0") || /\$\{/.test(value)) {
        throw new CliError("Use a literal upstream environment or configure interpolation in the trusted launcher.");
      }
      Object.defineProperty(environment.values, key, { value, enumerable: true });
    }
    argList.push("--upstream-env-file", environment.path);
  }
  for (const key of keys) argList.push("--pass-env", key);
  if (entry?.cwd !== undefined) {
    if (typeof entry.cwd !== "string") throw new CliError("The existing server cwd must be a string.");
    argList.push("--cwd", entry.cwd);
  }
  argList.push("--", ...original);

  const replacement: Record<string, unknown> = {
    ...(entry ?? {}),
    ...(client === "claude-code" ? { type: "stdio" } : {}),
    command: launcher[0],
    args: argList,
  };
  delete replacement.env;
  delete replacement.env_vars;
  delete replacement.cwd;
  const merged = { ...document, [descriptor.table]: { ...servers, [server]: replacement } };
  return isToml ? stringify(merged as Record<string, TomlPrimitive>) : JSON.stringify(merged, null, 2) + "\n";
}

export function upstreamEnvName(key: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /^(SHIELDMCP_|LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$|BASH_ENV$|ENV$)/i.test(key)) {
    throw new CliError("The MCP entry contains invalid or process-control environment settings. Wrap it manually.");
  }
  return key;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

async function safeParents(path: string, create = false, trusted = false): Promise<boolean> {
  const root = parsePath(path).root;
  const rootOwner = trusted && process.geteuid ? (await lstat(root)).uid : undefined;
  let parent = root;
  const parts = relative(root, dirname(path));
  for (const component of parts ? parts.split(sep) : []) {
    parent = join(parent, component);
    let info = await inspect(parent);
    if (!info) {
      if (!create) return false;
      await mkdir(parent, { mode: 0o700 }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
      info = await inspect(parent);
    }
    if (!info?.isDirectory()) throw new CliError("Config paths may not use symbolic links or non-directory parents.");
    if (trusted) trustedOwner(info.uid, info.mode, { rootOwner });
  }
  return true;
}

function trustedOwner(owner: number, mode: number, directory?: { rootOwner?: number }): void {
  // A mounted filesystem can report the administrator under a remapped ID.
  if (process.geteuid && ((owner !== 0 && owner !== process.geteuid() && owner !== directory?.rootOwner)
      || ((mode & 0o022) && !(directory && (mode & 0o1000))))) {
    throw new CliError("Trusted configuration requires owner-controlled paths.");
  }
}

export async function readManaged(path: string, trusted = false, privateFile = false): Promise<string | undefined> {
  if (!await safeParents(path, false, trusted)) return undefined;
  const info = await inspect(path);
  if (!info) return undefined;
  if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) {
    throw new CliError("Config must be a regular file below 4 MiB without other hard links.");
  }
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== info.size) {
      throw new CliError("Config changed while opening it.");
    }
    if (trusted) trustedOwner(opened.uid, opened.mode);
    if (privateFile && process.geteuid && (opened.mode & 0o077)) throw new CliError("Upstream environment files must be private.");
    const content = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(content, offset, content.length - offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const finished = await handle.stat();
    if (offset !== info.size || finished.mtimeMs !== info.mtimeMs || finished.ctimeMs !== info.ctimeMs) {
      throw new CliError("Config changed while reading it.");
    }
    const bytes = content.subarray(0, offset);
    const decoded = bytes.toString("utf8");
    if (!Buffer.from(decoded).equals(bytes)) throw new CliError("Config must be valid UTF-8.");
    return decoded;
  } finally {
    await handle.close();
  }
}

async function install(path: string, contents: string, original?: string, backupDirectory = dirname(path)): Promise<boolean> {
  const unique = randomUUID();
  const temp = join(dirname(path), `.shieldmcp-${unique}.tmp`);
  const lock = `${path}.shieldmcp.lock`;
  await safeParents(path, true);
  const handle = await open(lock, "wx", 0o600);
  try {
    await writeFile(temp, contents, { flag: "wx", mode: 0o600 });
    if (original === undefined) {
      await link(temp, path);
      return false;
    }
    if (await readManaged(path) !== original) throw new CliError("Client config changed while preparing the update.");
    const backup = join(backupDirectory, `${parsePath(path).base}.shieldmcp-${unique}.bak`);
    await safeParents(backup, true);
    await writeFile(backup, original, { flag: "wx", mode: 0o600 });
    if (await readManaged(path) !== original) throw new CliError("Client config changed while preparing the update.");
    await rename(temp, path);
    return true;
  } finally {
    await handle.close();
    await Promise.all([rm(temp, { force: true }), rm(lock, { force: true })]);
  }
}

export async function initialize(options: {
  workspace: string;
  client: Harness;
  server: string;
  command: string[];
  policy: string;
  file?: string;
  launcher: string[];
}): Promise<"unchanged" | "created" | "backed-up"> {
  const { policy, workspace, client, server, command } = options;
  const path = options.file ?? join(workspace, clients[client].file);
  if (path === policy) throw new CliError("Choose different paths for the policy and client config.");
  try {
    const previous = await readManaged(path);
    const gitDir = join(workspace, ".git");
    const trustedGit = (await inspect(gitDir))?.isDirectory()
      && await safeParents(join(gitDir, "config"), false, true).catch(() => false);
    const backupDirectory = trustedGit
      ? join(gitDir, "shieldmcp-config-backups") : join(homedir(), ".config", "shieldmcp", "client-files");
    const environment: { path: string; values?: Record<string, string> } = { path: join(backupDirectory, `upstream-env-${randomUUID()}.json`) };
    const next = mergeClientConfig(previous, client, server, policy, workspace, command, environment, options.launcher);
    const policySource = await readManaged(policy, true);
    if (policySource === undefined) {
      await install(policy, `mode: enforce\nmcp_firewall:\n  allowed_servers: [${JSON.stringify(server)}]\n  manifest: {}\nrollback:\n  retention_checkpoints: 10\n`);
    } else {
      try {
        parseGuardConfig(policySource);
      } catch {
        throw new CliError("The existing guard.config.yaml is invalid.");
      }
    }
    if (next === undefined) return "unchanged";
    if (environment.values) await install(environment.path, JSON.stringify(environment.values));
    return await install(path, next, previous, backupDirectory) ? "backed-up" : "created";
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not safely update client configuration.");
  }
}
