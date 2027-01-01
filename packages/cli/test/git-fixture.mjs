import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function disposableRepo() {
  const root = mkdtempSync(join(tmpdir(), "shieldmcp-test-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const write = (path, contents) => writeFileSync(join(root, path), contents);
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  write("tracked", "base\n");
  write(".gitignore", "ignored\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  return { root, git, write, dispose: () => rmSync(root, { force: true, recursive: true }) };
}
