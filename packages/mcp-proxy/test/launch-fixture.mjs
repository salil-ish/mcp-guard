import { createHash } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";

export const fixtureExecutable = realpathSync(process.execPath);

export async function fixtureDigest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

const executableDigest = fixtureDigest(fixtureExecutable);

export async function trustedHost(server, cwd, args, artifacts = []) {
  return {
    version: 1,
    servers: {
      [server]: {
        trust: "trusted_host",
        executable: { path: fixtureExecutable, sha256: await executableDigest },
        cwd,
        args,
        artifacts: await Promise.all(artifacts.map(async path => ({ path, sha256: await fixtureDigest(path) }))),
      },
    },
  };
}

export function trustedRemote(server, url) {
  return { version: 1, servers: { [server]: { trust: "trusted_remote", url } } };
}
