import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";

const safeConfig = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

function gitEnvironment(index?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_AUTHOR_NAME: "ShieldMCP",
    GIT_AUTHOR_EMAIL: "checkpoints@shieldmcp.invalid",
    GIT_COMMITTER_NAME: "ShieldMCP",
    GIT_COMMITTER_EMAIL: "checkpoints@shieldmcp.invalid",
  });
  if (index) env.GIT_INDEX_FILE = index;
  return env;
}

export function git(cwd: string, args: string[], options: {
  index?: string;
  input?: string | Buffer;
} = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", [...safeConfig, ...args], {
      cwd, env: gitEnvironment(options.index), shell: false, encoding: "buffer", maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) reject(new Error(`Git ${args[0]} failed`));
      else resolve(stdout);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}

export async function writeBlob(cwd: string, oid: string, file: string, mode: number): Promise<void> {
  const child = spawn("git", [...safeConfig, "cat-file", "blob", oid], {
    cwd, env: gitEnvironment(), shell: false, stdio: ["ignore", "pipe", "ignore"],
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0) resolve();
      else reject(new Error("Git cat-file failed"));
    });
  });
  const output = pipeline(child.stdout, createWriteStream(file, { flags: "wx", mode }));
  const results = await Promise.allSettled([exit, output]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

export function records(buffer: Buffer): string[] {
  const text = buffer.toString("utf8");
  if (!Buffer.from(text).equals(buffer)) throw new Error("Git paths must be valid UTF-8");
  return text.split("\0").slice(0, -1);
}
