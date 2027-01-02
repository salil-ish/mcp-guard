import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, parse } from "node:path";
import { type StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseDocument } from "yaml";
import { z } from "zod";
import { serviceUrl } from "./http.js";

export type Upstream =
  | ({ type: "stdio" } & Omit<StdioServerParameters, "stderr">)
  | { type: "sse"; url: string; headers?: Record<string, string> };

const absolutePath = z.string().max(4096).refine(path => isAbsolute(path) && !path.includes("\0"));
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const unsafeEnv = /^(SHIELDMCP_|LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$|BASH_ENV$|ENV$)/i;
const filePin = z.strictObject({ path: absolutePath, sha256: digest });
const profiles = z.discriminatedUnion("trust", [
  z.strictObject({
    trust: z.literal("trusted_host"),
    executable: filePin,
    args: z.array(z.string().max(16_384)).max(256),
    cwd: absolutePath,
    env_names: z.array(z.string().regex(envName).refine(name => !unsafeEnv.test(name))).max(128).default([]),
    environment_file: filePin.optional(),
    artifacts: z.array(filePin).max(32).default([]),
  }),
  z.strictObject({ trust: z.literal("trusted_remote"), url: z.string().max(4096) }),
  z.strictObject({ trust: z.literal("sandbox_required") }),
]);

const launchPolicySchema = z.strictObject({
  version: z.literal(1),
  servers: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), profiles),
});

export type LaunchPolicy = z.input<typeof launchPolicySchema>;

export class LaunchAuthorizationError extends Error {}

export function parseLaunchPolicy(source: string): LaunchPolicy {
  const document = parseDocument(source, { uniqueKeys: true, logLevel: "silent" });
  if (document.errors.length || document.warnings.length) throw new Error("Invalid launch policy");
  return launchPolicySchema.parse(document.toJS({ maxAliasCount: 0 }));
}

export function authorizeEnvironmentFile(policy: LaunchPolicy, serverId: string, file?: { path: string; source: string }): void {
  const profile = Object.hasOwn(policy.servers, serverId) ? policy.servers[serverId] : undefined;
  const pin = profile?.trust === "trusted_host" ? profile.environment_file : undefined;
  if (!pin && !file) return;
  if (!pin || !file || pin.path !== file.path || pin.sha256 !== createHash("sha256").update(file.source).digest("hex")) {
    reject("Upstream environment file does not match the trusted launch policy.");
  }
}

function reject(message: string): never {
  throw new LaunchAuthorizationError(message);
}

export function authorizeUpstream(serverId: string, requested: Upstream, policy: LaunchPolicy | undefined) {
  const parsed = launchPolicySchema.safeParse(policy);
  const grant = parsed.success && Object.hasOwn(parsed.data.servers, serverId) ? parsed.data.servers[serverId] : undefined;
  if (!grant || grant.trust === "sandbox_required") {
    reject("Upstream startup is not authorized. A verified isolated runner is unavailable.");
  }
  const upstream = structuredClone(requested);
  if (upstream.type === "sse") {
    if (grant.trust !== "trusted_remote" || grant.url !== upstream.url
        || Object.keys(upstream.headers ?? {}).some(header => header.toLowerCase() !== "authorization")) {
      reject("Upstream SSE endpoint does not match an authorized trusted remote profile.");
    }
    return { upstream };
  }
  const args = upstream.args ?? [];
  const variables = Object.keys(upstream.env ?? {});
  if (grant.trust !== "trusted_host" || grant.executable.path !== upstream.command
      || grant.cwd !== (upstream.cwd ?? process.cwd())
      || args.length !== grant.args.length || args.some((arg, index) => arg !== grant.args[index])
      || variables.length !== grant.env_names.length || variables.some(key => !grant.env_names.includes(key))
      || variables.some(name => !envName.test(name) || unsafeEnv.test(name))
      || (process.platform === "win32" && new Set(variables.map(key => key.toUpperCase())).size !== variables.length)
      || (process.platform === "win32" && !/\.exe$/i.test(upstream.command))) {
    reject("Upstream stdio command, working directory or environment does not match an authorized trusted host profile.");
  }
  // Make the authorized cwd explicit even for callers using the API default.
  upstream.cwd = grant.cwd;
  return { upstream, grant };
}

function sameFile(before: BigIntStats, after: BigIntStats) {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino
    && before.mode === after.mode && before.uid === after.uid && before.gid === after.gid
    && before.nlink === after.nlink && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function verifyFile(pin: z.infer<typeof filePin>, executable: boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (await realpath(pin.path) !== pin.path) throw new Error("Expected canonical path");
  const handle = await open(pin.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > 512n * 1024n * 1024n) throw new Error("Expected bounded regular file");
    if (process.geteuid) {
      const root = await lstat(parse(pin.path).root, { bigint: true });
      if ((info.mode & 0o022n) || ![0n, BigInt(process.geteuid()), root.uid].includes(info.uid)
          || (executable && (!(info.mode & 0o111n) || (info.mode & 0o6000n)))) {
        throw new Error("Unsafe pinned file owner or mode");
      }
    }
    const hash = createHash("sha256");
    for await (const part of handle.createReadStream({ autoClose: false, signal })) hash.update(part);
    if (hash.digest("hex") !== pin.sha256 || !sameFile(info, await handle.stat({ bigint: true }))) {
      throw new Error("Pinned file changed");
    }
    return info;
  } finally {
    await handle.close();
  }
}

export async function verifyHostLaunch(
  grant: Extract<z.output<typeof profiles>, { trust: "trusted_host" }>, signal?: AbortSignal,
): Promise<void> {
  try {
    const pins = [grant.executable, ...grant.artifacts];
    const identities: BigIntStats[] = [];
    for (const [index, pin] of pins.entries()) identities.push(await verifyFile(pin, index === 0, signal));
    if (await realpath(grant.cwd) !== grant.cwd || !(await lstat(grant.cwd)).isDirectory()) throw new Error("Invalid launch cwd");
    for (const [index, pin] of pins.entries()) {
      if (await realpath(pin.path) !== pin.path || !sameFile(identities[index], await lstat(pin.path, { bigint: true }))) {
        throw new Error("Pinned file was replaced");
      }
    }
    signal?.throwIfAborted();
  } catch {
    reject("Upstream executable, working directory or pinned artifact could not be verified.");
  }
}
