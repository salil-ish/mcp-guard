import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git, records } from "./process.js";

const prefix = "refs/shieldmcp/cp-";
const idPattern = /^\d{13}-[a-f0-9]{32}$/;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const interrupted = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START"];
type Entry = { mode: string; oid: string };
type Repo = { root: string; dir: string; head: string; branch: string };
type Snapshot = { id: string; entries: Map<string, Entry>; stats: Map<string, BigIntStats>; index: Buffer };

async function stat(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function checkPath(path: string): void {
  if (path.split("/").some(part => !part || part === "." || part === ".." || /^\.git$/i.test(part))
      || path.includes("\\")) throw new Error("Unsafe Git path");
}

async function fileStat(root: string, path: string) {
  checkPath(path);
  const parts = path.split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    const info = await stat(current);
    if (!info) return undefined;
    if (!info.isDirectory()) throw new Error("A Git path has an obstructed parent");
  }
  const info = await stat(join(root, path));
  if (info && (!info.isFile() || info.nlink !== 1n)) {
    throw new Error("Checkpoint paths must be regular files without additional hard links");
  }
  return info;
}

function sameFile(before: BigIntStats | undefined, after: BigIntStats | undefined): boolean {
  if (!before || !after) return before === after;
  return before.ino === after.ino && before.dev === after.dev && before.size === after.size
    && before.mode === after.mode && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function tree(output: Buffer): Map<string, Entry> {
  return new Map(records(output).map(record => {
    const tab = record.indexOf("\t");
    const [mode, kind, oid] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    checkPath(path);
    if (kind !== "blob" || !/^100(644|755)$/.test(mode) || !oidPattern.test(oid)) {
      throw new Error("Unsupported Git tree entry");
    }
    return [path, { mode, oid }];
  }));
}

async function repository(cwd: string): Promise<Repo> {
  const paths = (await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"])).toString().trimEnd().split("\n");
  const [root, dir, common] = paths;
  if (paths.length !== 3 || dir !== join(root, ".git") || dir !== common || process.platform === "win32") {
    throw new Error("Checkpointing requires a standard local Git worktree on Unix");
  }
  if (await realpath(dir) !== dir) throw new Error("Unsafe Git directory");
  const [head, branch, states, shared, ignoreCase] = await Promise.all([
    git(root, ["rev-parse", "--verify", "HEAD^{commit}"]),
    git(root, ["symbolic-ref", "HEAD"]),
    Promise.all(interrupted.map(path => stat(join(dir, path)))),
    git(root, ["rev-parse", "--shared-index-path"]),
    git(root, ["config", "--type=bool", "--default=false", "--get", "core.ignorecase"]),
  ]);
  if (states.some(Boolean) || shared.toString().trim() || ignoreCase.toString().trim() === "true") {
    throw new Error("Unsupported repository state for checkpoints");
  }
  if (!(await stat(join(dir, "index")))?.isFile()) throw new Error("A regular Git index is required");
  return { root, dir, head: head.toString().trim(), branch: branch.toString().trim() };
}

async function exclusive<T>(cwd: string, action: (repo: Repo, tmp: string) => Promise<T>): Promise<T> {
  const repo = await repository(resolve(cwd));
  const lock = join(repo.dir, "index.lock");
  const handle = await open(lock, "wx", 0o600);
  let temp: string | undefined;
  try {
    temp = await mkdtemp(join(repo.dir, "shieldmcp-"));
    const lockedRepo = await repository(repo.root);
    return await action(lockedRepo, temp);
  } finally {
    await handle.close();
    await rm(lock, { force: true });
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

async function capture(repo: Repo, temp: string): Promise<Snapshot> {
  const { root, dir } = repo;
  const id = `${Date.now()}-${randomUUID().replaceAll("-", "")}`;
  const staged = join(temp, "staged");
  const work = join(temp, "work");
  const index = await readFile(join(dir, "index"));
  await writeFile(staged, index);
  const [indexList, untracked] = await Promise.all([
    git(root, ["ls-files", "-v", "--stage", "-z"]),
    git(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
  ]);
  const indexPaths = records(indexList).map(record => {
    const tab = record.indexOf("\t");
    if (!/^H 100(?:644|755) [a-f0-9]+ 0$/.test(record.slice(0, tab))) {
      throw new Error("Unsupported Git index entry");
    }
    return record.slice(tab + 1);
  });
  // write-tree does not represent intent-to-add entries or their eventual blob.
  // The original index bytes are stored as well, preserving their flags.
  const paths = [...new Set([...indexPaths, ...records(untracked)])];
  const stats = new Map<string, BigIntStats>();
  for (const path of paths) {
    const info = await fileStat(root, path);
    if (info) stats.set(path, info);
  }

  const entries = new Map<string, Entry>();
  const files = [...stats.keys()];
  // Bound argv size and keep Git's output in the same order as the input paths.
  for (let start = 0; start < files.length; start += 32) {
    const batch = files.slice(start, start + 32);
    const hashes = (await git(root, ["hash-object", "-w", "--no-filters", "--", ...batch.map(path => `./${path}`)])).toString().trim().split("\n");
    for (const [offset, path] of batch.entries()) {
      const info = stats.get(path)!;
      const oid = hashes[offset];
      if (!oidPattern.test(oid) || !sameFile(info, await fileStat(root, path))) {
        throw new Error("Worktree changed during checkpoint");
      }
      entries.set(path, { mode: (info.mode & 0o100n) ? "100755" : "100644", oid });
    }
  }
  const [stagedTree, indexBlob, branchBlob] = await Promise.all([
    git(root, ["write-tree"], { index: staged }),
    git(root, ["hash-object", "-w", "--stdin"], { input: index }),
    git(root, ["hash-object", "-w", "--stdin"], { input: repo.branch }),
    git(root, ["read-tree", "--empty"], { index: work }),
  ]);
  await git(root, ["update-index", "-z", "--index-info"], {
    index: work,
    input: [...entries].map(([path, entry]) => `${entry.mode} ${entry.oid}\t${path}\0`).join(""),
  });
  const [workTree, metadataTree] = await Promise.all([
    git(root, ["write-tree"], { index: work }),
    git(root, ["mktree"], {
      input: `100644 blob ${branchBlob.toString().trim()}\tbranch\n100644 blob ${indexBlob.toString().trim()}\tindex\n040000 tree ${stagedTree.toString().trim()}\tstaged\n`,
    }),
  ]);
  const metadata = (await git(root, ["commit-tree", metadataTree.toString().trim(), "-m", "ShieldMCP index"])).toString().trim();
  const commit = (await git(root, ["commit-tree", workTree.toString().trim(), "-p", repo.head, "-p", metadata, "-m", "ShieldMCP checkpoint"])).toString().trim();
  await verifyBase(repo, index);
  await git(root, ["update-ref", `${prefix}${id}`, commit, ""]);
  return { id, entries, stats, index };
}

async function verifyBase(repo: Repo, index: Buffer): Promise<void> {
  const current = await repository(repo.root);
  if (current.head !== repo.head || current.branch !== repo.branch || !index.equals(await readFile(join(repo.dir, "index")))) {
    throw new Error("Git HEAD or index changed during checkpoint operation");
  }
}

async function prune(repo: Repo, retention: number, newest: string): Promise<void> {
  const output = (await git(repo.root, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/shieldmcp"])).toString().trim();
  const refs = output.split("\n").map(line => line.split(" ")).filter(([ref]) => ref.startsWith(prefix) && idPattern.test(ref.slice(prefix.length)));
  const expired = refs.filter(([ref]) => ref !== prefix + newest).sort(([left], [right]) => right.localeCompare(left)).slice(retention - 1);
  if (expired.length) await git(repo.root, ["update-ref", "--stdin"], {
    input: expired.map(([ref, oid]) => `delete ${ref} ${oid}\n`).join(""),
  });
}

function validateRetention(retention: number) {
  if (!Number.isInteger(retention) || retention < 1 || retention > 1_000) throw new Error("Invalid checkpoint retention");
}

export async function createCheckpoint(cwd: string, retention: number): Promise<string> {
  validateRetention(retention);
  return exclusive(cwd, async (repo, temp) => {
    const snapshot = await capture(repo, temp);
    await prune(repo, retention, snapshot.id);
    return snapshot.id;
  });
}

export async function rollback(cwd: string, id: string, retention: number, confirmed: boolean): Promise<string> {
  if (confirmed !== true) throw new Error("Rollback requires explicit confirmation");
  if (!idPattern.test(id)) throw new Error("Invalid checkpoint ID");
  validateRetention(retention);
  return exclusive(cwd, async (repo, temp) => {
    const ref = prefix + id;
    const [base, branch, listing, index] = await Promise.all([
      git(repo.root, ["rev-parse", "--verify", `${ref}^1`]),
      git(repo.root, ["cat-file", "blob", `${ref}^2:branch`]),
      git(repo.root, ["ls-tree", "-rz", ref]),
      git(repo.root, ["cat-file", "blob", `${ref}^2:index`]),
    ]);
    if (base.toString().trim() !== repo.head || branch.toString() !== repo.branch) {
      throw new Error("Checkpoint belongs to a different branch or HEAD");
    }
    const target = tree(listing);
    const restored = join(temp, "restored");
    await writeFile(restored, index, { mode: 0o600 });
    const stagedTree = (await git(repo.root, ["write-tree"], { index: restored })).toString().trim();
    if (stagedTree !== (await git(repo.root, ["rev-parse", `${ref}^2:staged`])).toString().trim()) {
      throw new Error("Checkpoint index does not match its staged tree");
    }
    // Keep the captured index bytes, including intent-to-add and index flags.
    await writeFile(restored, index);
    const recovery = await capture(repo, temp);
    const changes = [...new Set([...target.keys(), ...recovery.entries.keys()])].filter(path => {
      const before = recovery.entries.get(path);
      const after = target.get(path);
      return before?.oid !== after?.oid || before?.mode !== after?.mode;
    });
    try {
      for (const path of changes) {
        const actual = await fileStat(repo.root, path);
        if (!sameFile(recovery.stats.get(path), actual)) throw new Error("Worktree path is occupied or changed");
      }
      await verifyBase(repo, recovery.index);
      for (const path of changes) {
        const entry = target.get(path);
        const destination = join(repo.root, path);
        const before = recovery.stats.get(path);
        if (!entry) {
          if (!sameFile(before, await fileStat(repo.root, path))) throw new Error("Worktree changed during rollback");
          await unlink(destination);
          continue;
        }
        const contents = await git(repo.root, ["cat-file", "blob", entry.oid]);
        if (!sameFile(before, await fileStat(repo.root, path))) throw new Error("Worktree changed during rollback");
        await mkdir(dirname(destination), { recursive: true });
        const mode = Number(before?.mode ?? 0o100644n) & 0o666;
        const replacement = join(dirname(destination), `.shieldmcp-${randomUUID()}.tmp`);
        try {
          await writeFile(replacement, contents, { flag: "wx", mode: entry.mode === "100755" ? mode | 0o111 : mode });
          if (!sameFile(before, await fileStat(repo.root, path))) throw new Error("Worktree changed during rollback");
          if (before) await rename(replacement, destination);
          else await link(replacement, destination);
        } finally {
          await rm(replacement, { force: true });
        }
      }
      await verifyBase(repo, recovery.index);
      await rename(restored, join(repo.dir, "index"));
    } catch (error) {
      throw new Error(`Rollback stopped. Recovery checkpoint: ${recovery.id}. Check the worktree before retrying.`, { cause: error });
    }
    try {
      await prune(repo, retention, recovery.id);
    } catch (error) {
      throw new Error(`Rollback applied. Could not prune old checkpoints. Recovery checkpoint: ${recovery.id}.`, { cause: error });
    }
    return recovery.id;
  });
}
