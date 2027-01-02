import { chmodSync, mkdirSync, statSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createCheckpoint, rollback } from "../src/git/index.js";
import { disposableRepo } from "./git-fixture.mjs";

it("restores exact staged, unstaged and untracked content and keeps a recovery checkpoint", async () => {
  const { root, git, write, dispose } = disposableRepo();
  try {
    write("tracked", "stash\n");
    git("stash", "push", "-q");
    const history = git("log", "-1", "--format=%H");
    const stash = git("stash", "list");
    write("tracked", "stage\n");
    git("add", "tracked");
    write("tracked", "work\r\n");
    write("untracked\nname", Buffer.from([0, 255]));
    write("ignored", "ignore");
    write("intent", "intent");
    git("add", "-N", "intent");
    const status = git("status", "--porcelain", "-z");
    const index = readFileSync(join(root, ".git/index"));
    const checkpoint = await createCheckpoint(root, 4);
    expect(readFileSync(join(root, ".git/index"))).toEqual(index);
    expect(git("status", "--porcelain", "-z")).toBe(status);

    write("tracked", "new");
    git("add", "tracked");
    unlinkSync(join(root, "untracked\nname"));
    write("new", "new");
    await expect(rollback(root, checkpoint, 4, false)).rejects.toThrow("confirmation");
    expect(readFileSync(join(root, "tracked"), "utf8")).toBe("new");
    const recovery = await rollback(root, checkpoint, 4, true);

    expect(readFileSync(join(root, ".git/index"))).toEqual(index);
    expect(git("show", ":tracked")).toBe("stage\n");
    expect(readFileSync(join(root, "tracked"), "utf8")).toBe("work\r\n");
    expect(readFileSync(join(root, "untracked\nname"))).toEqual(Buffer.from([0, 255]));
    expect(readFileSync(join(root, "ignored"), "utf8")).toBe("ignore");
    expect(git("status", "--porcelain", "-z")).toBe(status);
    expect(git("log", "-1", "--format=%H")).toBe(history);
    expect(git("stash", "list")).toBe(stash);
    await rollback(root, recovery, 4, true);
    expect(readFileSync(join(root, "new"), "utf8")).toBe("new");
  } finally {
    dispose();
  }
});

it("prunes old refs and rejects collisions, symlinks, locks and a changed HEAD", async () => {
  const { root, git, write, dispose } = disposableRepo();
  try {
    const old = await createCheckpoint(root, 1);
    mkdirSync(join(root, "directory"));
    write("directory/file", "saved");
    const checkpoint = await createCheckpoint(root, 1);
    expect(git("for-each-ref", "--format=%(refname)", "refs/shieldmcp")).toBe(`refs/shieldmcp/cp-${checkpoint}\n`);
    await expect(rollback(root, old, 1, true)).rejects.toThrow();
    unlinkSync(join(root, "directory/file"));
    write(".git/info/exclude", "directory/file\n");
    write("directory/file", "ignored");
    await expect(rollback(root, checkpoint, 1, true)).rejects.toThrow("Recovery checkpoint");
    expect(readFileSync(join(root, "directory/file"), "utf8")).toBe("ignored");
    symlinkSync("tracked", join(root, "link"));
    await expect(createCheckpoint(root, 1)).rejects.toThrow("regular files");
    unlinkSync(join(root, "link"));
    write(".git/index.lock", "other writer");
    await expect(createCheckpoint(root, 1)).rejects.toThrow();
    expect(readFileSync(join(root, ".git/index.lock"), "utf8")).toBe("other writer");
    unlinkSync(join(root, ".git/index.lock"));
    git("commit", "--allow-empty", "-qm", "advance");
    await expect(rollback(root, checkpoint, 1, true)).rejects.toThrow("different branch or HEAD");
  } finally {
    dispose();
  }
});

it("restores blobs larger than the Git command output buffer", async () => {
  const { root, write, dispose } = disposableRepo();
  const bytes = 65 * 1024 * 1024;
  try {
    write("large", Buffer.alloc(bytes, 0x61));
    const checkpoint = await createCheckpoint(root, 3);
    write("large", "replacement");
    await rollback(root, checkpoint, 3, true);
    expect(statSync(join(root, "large")).size).toBe(bytes);
    const restored = readFileSync(join(root, "large"));
    expect(restored[0]).toBe(0x61);
    expect(restored[bytes - 1]).toBe(0x61);
  } finally {
    dispose();
  }
});

it("restores private permission bits for recreated and mode-only files", async () => {
  const { root, write, dispose } = disposableRepo();
  try {
    const tracked = join(root, "tracked");
    const privateFile = join(root, "private");
    chmodSync(tracked, 0o600);
    write("private", "fixture\n");
    chmodSync(privateFile, 0o600);
    const checkpoint = await createCheckpoint(root, 3);
    chmodSync(tracked, 0o644);
    unlinkSync(privateFile);
    await rollback(root, checkpoint, 3, true);
    expect(statSync(tracked).mode & 0o777).toBe(0o600);
    expect(statSync(privateFile).mode & 0o777).toBe(0o600);
  } finally {
    dispose();
  }
});

it("creates local unsigned checkpoints even when user commits require a signer", async () => {
  const { root, git, dispose } = disposableRepo();
  try {
    git("config", "commit.gpgSign", "true");
    git("config", "gpg.program", "unavailable-fixture-signer");
    const checkpoint = await createCheckpoint(root, 3);
    expect(git("cat-file", "commit", `refs/shieldmcp/cp-${checkpoint}`)).not.toContain("gpgsig");
  } finally {
    dispose();
  }
});

it("rejects subdirectory scope and interrupted, sparse and partial repository states", async () => {
  const { root, git, write, dispose } = disposableRepo();
  try {
    mkdirSync(join(root, "subdirectory"));
    await expect(createCheckpoint(join(root, "subdirectory"), 3)).rejects.toThrow("root of a standard local Git worktree");
    write(".git/MERGE_HEAD", git("rev-parse", "HEAD"));
    await expect(createCheckpoint(root, 3)).rejects.toThrow("Unsupported repository state");
    unlinkSync(join(root, ".git/MERGE_HEAD"));
    git("update-index", "--skip-worktree", "tracked");
    await expect(createCheckpoint(root, 3)).rejects.toThrow("Unsupported Git index entry");
    git("update-index", "--no-skip-worktree", "tracked");
    git("config", "remote.fixture.promisor", "true");
    await expect(createCheckpoint(root, 3)).rejects.toThrow("Unsupported repository state");
    expect(git("for-each-ref", "refs/shieldmcp")).toBe("");
  } finally {
    dispose();
  }
});

it("keeps working files and index intact when any replacement blob is missing", async () => {
  const { root, git, write, dispose } = disposableRepo();
  try {
    write("tracked", "restore tracked\n");
    write("untracked", "restore untracked\n");
    const id = await createCheckpoint(root, 4);
    const oid = git("rev-parse", `refs/shieldmcp/cp-${id}:untracked`).trim();
    unlinkSync(join(root, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
    write("tracked", "current tracked\n");
    write("untracked", "current untracked\n");
    const index = readFileSync(join(root, ".git/index"));
    await expect(rollback(root, id, 4, true)).rejects.toThrow("Recovery checkpoint");
    expect(readFileSync(join(root, "tracked"), "utf8")).toBe("current tracked\n");
    expect(readFileSync(join(root, "untracked"), "utf8")).toBe("current untracked\n");
    expect(readFileSync(join(root, ".git/index"))).toEqual(index);
  } finally {
    dispose();
  }
});
