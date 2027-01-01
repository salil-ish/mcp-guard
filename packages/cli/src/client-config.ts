import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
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

export function mergeClientConfig(input: string | undefined, client: Harness, server: string, config: string, workspace: string, command: string[]): string | undefined {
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
  if (entry?.command === "shieldmcp" && existingArgs[0] === "wrap" && command.length === 0) return undefined;
  if (entry && command.length) throw new CliError("The server ID is already in use. Omit the command to wrap that entry.");
  if (entry && (typeof entry.command !== "string" || !entry.command || entry.url !== undefined || (entry.type !== undefined && entry.type !== "stdio"))) {
    throw new CliError("Automatic wrapping supports existing stdio entries. Configure SSE with shieldmcp wrap --sse.");
  }
  const original = entry ? [entry.command as string, ...existingArgs] : command;
  if (!original[0]) throw new CliError("Supply an existing server ID or a command after --.");

  const argList = ["wrap", "--config", config, "--workspace", workspace, "--server", server];
  const keys = new Set(Object.keys(entry?.env === undefined ? {} : object(entry.env)));
  if (Array.isArray(entry?.env_vars)) {
    for (const item of entry.env_vars) {
      const key = typeof item === "string" ? item : object(item).name;
      if (typeof key !== "string") throw new CliError("Invalid MCP environment variable name.");
      keys.add(key);
    }
  }
  for (const key of keys) argList.push("--pass-env", key);
  if (entry?.cwd !== undefined) {
    if (typeof entry.cwd !== "string") throw new CliError("The existing server cwd must be a string.");
    argList.push("--cwd", entry.cwd);
  }
  argList.push("--", ...original);

  const replacement = {
    ...(entry ?? {}),
    ...(client === "claude-code" ? { type: "stdio" } : {}),
    command: "shieldmcp",
    args: argList,
  };
  const merged = { ...document, [descriptor.table]: { ...servers, [server]: replacement } };
  return isToml ? stringify(merged as Record<string, TomlPrimitive>) : JSON.stringify(merged, null, 2) + "\n";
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

async function safeParents(path: string, create = false): Promise<boolean> {
  const root = parsePath(path).root;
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
  }
  return true;
}

async function readManaged(path: string): Promise<string | undefined> {
  if (!await safeParents(path)) return undefined;
  const info = await inspect(path);
  if (!info) return undefined;
  if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) {
    throw new CliError("Config must be a regular file below 4 MiB without other hard links.");
  }
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat();
    if (opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== info.size) {
      throw new CliError("Config changed while opening it.");
    }
    const content = await handle.readFile();
    const decoded = content.toString("utf8");
    if (!Buffer.from(decoded).equals(content)) throw new CliError("Config must be valid UTF-8.");
    return decoded;
  } finally {
    await handle.close();
  }
}

async function install(path: string, contents: string, original?: string): Promise<boolean> {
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
    await writeFile(`${path}.shieldmcp-${unique}.bak`, original, { flag: "wx", mode: 0o600 });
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
}): Promise<"unchanged" | "created" | "backed-up"> {
  const { policy, workspace, client, server, command } = options;
  const path = options.file ?? join(workspace, clients[client].file);
  if (path === policy) throw new CliError("Choose different paths for the policy and client config.");
  try {
    const previous = await readManaged(path);
    const next = mergeClientConfig(previous, client, server, policy, workspace, command);
    const policySource = await readManaged(policy);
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
    return await install(path, next, previous) ? "backed-up" : "created";
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not safely update client configuration.");
  }
}
