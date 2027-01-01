import { execFile } from "node:child_process";

export function git(cwd: string, args: string[], options: {
  index?: string;
  input?: string | Buffer;
} = {}): Promise<Buffer> {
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
  if (options.index) env.GIT_INDEX_FILE = options.index;
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd, env, shell: false, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(new Error(`Git ${args[0]} failed`));
        else resolve(stdout);
      });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}

export function records(buffer: Buffer): string[] {
  const text = buffer.toString("utf8");
  if (!Buffer.from(text).equals(buffer)) throw new Error("Git paths must be valid UTF-8");
  return text.split("\0").slice(0, -1);
}
