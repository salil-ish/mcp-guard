import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const safeConfig = [
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false",
];

function gitEnvironment(index?: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_PAGER: "cat",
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

export async function hashOpenFiles(cwd: string, files: FileHandle[]): Promise<string[]> {
  const fdPath = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  const paths = files.map((_, index) => `${fdPath}/${index + 3}`);
  const child = spawn("git", [...safeConfig, "hash-object", "-w", "--no-filters", "--", ...paths], {
    cwd, env: gitEnvironment(), shell: false, stdio: ["ignore", "pipe", "ignore", ...files.map(file => file.fd)],
  });
  const hashes: Buffer[] = [];
  child.stdout!.on("data", chunk => hashes.push(chunk));
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("Git hash-object failed")));
  });
  return Buffer.concat(hashes).toString().trim().split("\n");
}

export async function requireSafeDiffConfig(cwd: string): Promise<void> {
  // A worktree diff can invoke clean/process filters independently of textconv.
  const config = await git(cwd, ["config", "--null", "--name-only", "--list"]);
  if (records(config).some(key => /^filter\..+\.(clean|process)$|^extensions\.partialclone$|^remote\..+\.promisor$/is.test(key))) {
    throw new Error("External Git filters and partial clones are unsupported for diff scanning");
  }
}

export async function writeBlobs(cwd: string, blobs: Array<{ oid: string; file: string }>): Promise<void> {
  if (!blobs.length) return;
  const child = spawn("git", [...safeConfig, "cat-file", "--batch"], {
    cwd, env: gitEnvironment(), shell: false, stdio: ["pipe", "pipe", "ignore"],
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0) resolve();
      else reject(new Error("Git cat-file failed"));
    });
  });
  const input = pipeline(Readable.from(blobs.map(({ oid }) => oid + "\n")), child.stdin);
  const output = (async () => {
    const stream = child.stdout[Symbol.asyncIterator]();
    let buffered = Buffer.alloc(0) as Buffer;
    async function refill(): Promise<void> {
      const next = await stream.next();
      if (next.done) throw new Error("Incomplete Git batch reply");
      buffered = next.value;
    }
    for (const { oid, file } of blobs) {
      let line = buffered.indexOf(10);
      if (line < 0) {
        const prefix = buffered;
        await refill();
        buffered = Buffer.concat([prefix, buffered]);
        line = buffered.indexOf(10);
        // A header can straddle more than two chunks on a short pipe read.
        while (line < 0 && buffered.length < 128) {
          const partial = buffered;
          await refill();
          buffered = Buffer.concat([partial, buffered]);
          line = buffered.indexOf(10);
        }
      }
      if (line < 0 || line > 128) throw new Error("Invalid Git batch header");
      const fields = /^([a-f0-9]+) blob (\d+)$/.exec(buffered.subarray(0, line).toString("ascii"));
      const size = Number(fields?.[2]);
      if (fields?.[1] !== oid || !Number.isSafeInteger(size)) throw new Error("Invalid Git batch object");
      buffered = buffered.subarray(line + 1);
      async function* contents() {
        let remaining = size;
        while (remaining > 0) {
          if (!buffered.length) await refill();
          const length = Math.min(buffered.length, remaining);
          const chunk = buffered.subarray(0, length);
          buffered = buffered.subarray(length);
          remaining -= length;
          yield chunk;
        }
      }
      await pipeline(Readable.from(contents()), createWriteStream(file, { flags: "wx", mode: 0o600 }));
      if (!buffered.length) await refill();
      if (buffered[0] !== 10) throw new Error("Invalid Git batch delimiter");
      buffered = buffered.subarray(1);
    }
    if (buffered.length || !(await stream.next()).done) throw new Error("Unexpected Git batch output");
  })().catch(error => {
    child.kill();
    throw error;
  });
  const results = await Promise.allSettled([exit, input, output]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

export function records(buffer: Buffer): string[] {
  const text = buffer.toString("utf8");
  if (!Buffer.from(text).equals(buffer)) throw new Error("Git paths must be valid UTF-8");
  return text.split("\0").slice(0, -1);
}
