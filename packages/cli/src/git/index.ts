import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { git, hashOpenFiles, records, writeBlobs } from "./process.js";

const prefix = "refs/shieldmcp/cp-";
const idPattern = /^\d{13}-[a-f0-9]{32}$/;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const fileBatchSize = 32;
const interrupted = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START"];
type Entry = { mode: string; oid: string; permissions?: number };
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

async function openParent(root: string, path: string, create: boolean): Promise<{ path: string; handle?: FileHandle }> {
  checkPath(path);
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  // Linux exposes open directory descriptors as paths to the corresponding
  // directory. Walk one component at a time without following worktree links.
  if (process.platform !== "linux") {
    const destination = join(root, path);
    await fileStat(root, path);
    if (create) await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    return { path: destination };
  }
  const parts = path.split("/");
  const filename = parts.pop()!;
  let handle = await open(root, flags);
  try {
    for (const component of parts) {
      const next = `/proc/self/fd/${handle.fd}/${component}`;
      if (create) await mkdir(next, { mode: 0o700 }).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
      const child = await open(next, flags);
      await handle.close();
      handle = child;
    }
    return { path: `/proc/self/fd/${handle.fd}/${filename}`, handle };
  } catch (error) {
    await handle.close();
    throw error;
  }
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
  if (info && (!info.isFile() || info.nlink !== 1n || (info.mode & 0o7000n) !== 0n)) {
    throw new Error("Checkpoint paths must be regular files without additional hard links or special mode bits");
  }
  return info;
}

async function inspectPaths(root: string, paths: string[], inspect: (path: string, info: BigIntStats | undefined) => void): Promise<void> {
  for (let start = 0; start < paths.length; start += fileBatchSize) {
    const batch = paths.slice(start, start + fileBatchSize);
    const stats = await Promise.all(batch.map(path => fileStat(root, path)));
    batch.forEach((path, index) => inspect(path, stats[index]));
  }
}

function sameFile(before: BigIntStats | undefined, after: BigIntStats | undefined, moved = false): boolean {
  if (!before || !after) return before === after;
  return before.ino === after.ino && before.dev === after.dev && before.size === after.size
    && before.mode === after.mode && before.mtimeNs === after.mtimeNs && (moved || before.ctimeNs === after.ctimeNs) && before.nlink === after.nlink;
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

async function repositoryPaths(cwd: string): Promise<Pick<Repo, "root" | "dir">> {
  const paths = (await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"])).toString().trimEnd().split("\n");
  const [root, dir, common] = paths;
  if (paths.length !== 3 || cwd !== root || dir !== join(root, ".git") || dir !== common || process.platform === "win32") {
    throw new Error("Checkpointing requires the root of a standard local Git worktree on Unix");
  }
  if (await realpath(dir) !== dir) throw new Error("Unsafe Git directory");
  return { root, dir };
}

async function repositoryState({ root, dir }: Pick<Repo, "root" | "dir">): Promise<Repo> {
  const [head, branch, states, shared, ignoreCase, configuration] = await Promise.all([
    git(root, ["rev-parse", "--verify", "HEAD^{commit}"]),
    git(root, ["symbolic-ref", "HEAD"]),
    Promise.all(interrupted.map(path => stat(join(dir, path)))),
    git(root, ["rev-parse", "--shared-index-path"]),
    git(root, ["config", "--type=bool", "--default=false", "--get", "core.ignorecase"]),
    git(root, ["config", "--null", "--name-only", "--list"]),
  ]);
  if (records(configuration).some(key => /^extensions\.partialclone$|^remote\..+\.promisor$/i.test(key))
      || states.some(Boolean) || shared.toString().trim() || ignoreCase.toString().trim() === "true") {
    throw new Error("Unsupported repository state for checkpoints");
  }
  const index = await stat(join(dir, "index"));
  if (!index?.isFile() || index.nlink !== 1n) throw new Error("A regular Git index is required");
  return { root, dir, head: head.toString().trim(), branch: branch.toString().trim() };
}

async function exclusive<T>(cwd: string, action: (repo: Repo, tmp: string) => Promise<T>): Promise<T> {
  const paths = await repositoryPaths(resolve(cwd));
  const lock = join(paths.dir, "index.lock");
  const handle = await open(lock, "wx", 0o600);
  let temp: string | undefined;
  try {
    temp = await mkdtemp(join(paths.dir, "shieldmcp-"));
    const lockedRepo = await repositoryState(paths);
    return await action(lockedRepo, temp);
  } finally {
    const owned = await handle.stat({ bigint: true });
    const current = await stat(lock);
    await handle.close();
    if (current?.ino === owned.ino && current.dev === owned.dev) await rm(lock, { force: true });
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
  await inspectPaths(root, paths, (path, info) => {
    if (info) stats.set(path, info);
  });

  const entries = new Map<string, Entry>();
  const files = [...stats.keys()];
  // Bound argv size and keep Git's output in the same order as the input paths.
  for (let start = 0; start < files.length; start += fileBatchSize) {
    const batch = files.slice(start, start + fileBatchSize);
    const opened = await Promise.allSettled(batch.map(async path => {
      const parent = await openParent(root, path, false);
      try {
        return await open(parent.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } finally {
        await parent.handle?.close();
      }
    }));
    const handles = opened.flatMap(entry => entry.status === "fulfilled" ? [entry.value] : []);
    let hashes: string[];
    try {
      if (handles.length !== batch.length) throw new Error("Worktree path changed while opening it");
      const descriptorStats = await Promise.allSettled(handles.map(handle => handle.stat({ bigint: true })));
      if (descriptorStats.some((info, offset) => info.status === "rejected" || !sameFile(stats.get(batch[offset]), info.value))) {
        throw new Error("Worktree file changed while opening it");
      }
      hashes = await hashOpenFiles(root, handles);
    } finally {
      await Promise.allSettled(handles.map(handle => handle.close()));
    }
    const current = await Promise.all(batch.map(path => fileStat(root, path)));
    for (const [offset, path] of batch.entries()) {
      const info = stats.get(path)!;
      const oid = hashes[offset];
      if (!oidPattern.test(oid) || !sameFile(info, current[offset])) {
        throw new Error("Worktree changed during checkpoint");
      }
      entries.set(path, {
        mode: (info.mode & 0o100n) ? "100755" : "100644",
        oid,
        permissions: Number(info.mode & 0o777n),
      });
    }
  }
  const [stagedTree, indexBlob, branchBlob, permissionsBlob] = await Promise.all([
    git(root, ["write-tree"], { index: staged }),
    git(root, ["hash-object", "-w", "--stdin"], { input: index }),
    git(root, ["hash-object", "-w", "--stdin"], { input: repo.branch }),
    git(root, ["hash-object", "-w", "--stdin"], { input: JSON.stringify([...entries].map(([path, entry]) => [path, entry.permissions])) }),
    git(root, ["read-tree", "--empty"], { index: work }),
  ]);
  await git(root, ["update-index", "-z", "--index-info"], {
    index: work,
    input: [...entries].map(([path, entry]) => `${entry.mode} ${entry.oid}\t${path}\0`).join(""),
  });
  const [workTree, metadataTree] = await Promise.all([
    git(root, ["write-tree"], { index: work }),
    git(root, ["mktree"], {
      input: `100644 blob ${branchBlob.toString().trim()}\tbranch\n100644 blob ${indexBlob.toString().trim()}\tindex\n100644 blob ${permissionsBlob.toString().trim()}\tpermissions\n040000 tree ${stagedTree.toString().trim()}\tstaged\n`,
    }),
  ]);
  const metadata = (await git(root, ["commit-tree", metadataTree.toString().trim(), "-m", "ShieldMCP index"])).toString().trim();
  const commit = (await git(root, ["commit-tree", workTree.toString().trim(), "-p", repo.head, "-p", metadata, "-m", "ShieldMCP checkpoint"])).toString().trim();
  const currentUntracked = await git(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  if (!untracked.equals(currentUntracked)) throw new Error("Untracked files changed during checkpoint");
  await inspectPaths(root, paths, (path, info) => {
    if (!sameFile(stats.get(path), info)) throw new Error("Worktree changed during checkpoint");
  });
  await verifyBase(repo, index);
  await git(root, ["update-ref", "--no-deref", `${prefix}${id}`, commit, ""]);
  return { id, entries, stats, index };
}

async function verifyBase(repo: Repo, index: Buffer): Promise<void> {
  const indexPath = join(repo.dir, "index");
  const current = await stat(indexPath);
  if (!current?.isFile() || current.nlink !== 1n) throw new Error("A regular Git index is required");
  const [head, branch, currentIndex, states] = await Promise.all([
    git(repo.root, ["rev-parse", "--verify", "HEAD^{commit}"]),
    git(repo.root, ["symbolic-ref", "HEAD"]),
    readFile(indexPath),
    Promise.all(interrupted.map(path => stat(join(repo.dir, path)))),
  ]);
  if (head.toString().trim() !== repo.head || branch.toString().trim() !== repo.branch
      || !index.equals(currentIndex) || states.some(Boolean) || !sameFile(current, await stat(indexPath))) {
    throw new Error("Git HEAD or index changed during checkpoint operation");
  }
}

async function prune(repo: Repo, retention: number, newest: string): Promise<void> {
  const output = (await git(repo.root, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/shieldmcp"])).toString().trim();
  const refs = output.split("\n").map(line => line.split(" ")).filter(([ref]) => ref.startsWith(prefix) && idPattern.test(ref.slice(prefix.length)));
  const expired = refs.filter(([ref]) => ref !== prefix + newest).sort(([left], [right]) => right.localeCompare(left)).slice(retention - 1);
  if (expired.length) await git(repo.root, ["update-ref", "--no-deref", "--stdin"], {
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
    const ref = (await git(repo.root, ["rev-parse", "--verify", `${prefix + id}^{commit}`])).toString().trim();
    if (!oidPattern.test(ref)) throw new Error("Invalid checkpoint commit");
    const [base, branch, listing, index, permissions, expectedStaged] = await Promise.all([
      git(repo.root, ["rev-parse", "--verify", `${ref}^1`]),
      git(repo.root, ["cat-file", "blob", `${ref}^2:branch`]),
      git(repo.root, ["ls-tree", "-rz", ref]),
      git(repo.root, ["cat-file", "blob", `${ref}^2:index`]),
      git(repo.root, ["ls-tree", "--name-only", `${ref}^2`, "--", "permissions"]),
      git(repo.root, ["rev-parse", `${ref}^2:staged`]),
    ]);
    if (base.toString().trim() !== repo.head || branch.toString() !== repo.branch) {
      throw new Error("Checkpoint belongs to a different branch or HEAD");
    }
    const target = tree(listing);
    if (permissions.length) {
      const modes = new Map<unknown, unknown>(JSON.parse(
        (await git(repo.root, ["cat-file", "blob", `${ref}^2:permissions`])).toString("utf8"),
      ));
      if (modes.size !== target.size) throw new Error("Checkpoint permissions do not match its worktree");
      for (const [path, entry] of target) {
        const mode = modes.get(path);
        if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777
            || Boolean(mode & 0o100) !== (entry.mode === "100755")) throw new Error("Invalid checkpoint permissions");
        entry.permissions = mode;
      }
    }
    const restored = join(temp, "restored");
    await writeFile(restored, index, { mode: 0o600 });
    const stagedTree = (await git(repo.root, ["write-tree"], { index: restored })).toString().trim();
    if (stagedTree !== expectedStaged.toString().trim()) {
      throw new Error("Checkpoint index does not match its staged tree");
    }
    // Keep the captured index bytes, including intent-to-add and index flags.
    await writeFile(restored, index);
    const recovery = await capture(repo, temp);
    const changes = [...new Set([...target.keys(), ...recovery.entries.keys()])].filter(path => {
      const before = recovery.entries.get(path);
      const after = target.get(path);
      return before?.oid !== after?.oid || before?.mode !== after?.mode
        || (after?.permissions !== undefined && before?.permissions !== after.permissions);
    });
    const displacedDir = join(repo.dir, `shieldmcp-displaced-${recovery.id}`);
    const displaced = new Map<string, string>();
    try {
      await inspectPaths(repo.root, changes, (path, info) => {
        if (!sameFile(recovery.stats.get(path), info)) {
          throw new Error("Worktree path is occupied or changed");
        }
      });
      const staged = changes.flatMap((path, offset) => {
        const entry = target.get(path);
        if (!entry) return [];
        return [{ path, oid: entry.oid, file: join(temp, `replacement-${offset}`),
          mode: entry.permissions ?? (entry.mode === "100755" ? 0o700 : 0o600) }];
      });
      await writeBlobs(repo.root, staged);
      for (const { file, mode } of staged) {
        await chmod(file, mode);
      }
      const replacements = new Map(staged.map(({ path, file }) => [path, file]));
      await verifyBase(repo, recovery.index);
      if (changes.some(path => recovery.stats.has(path))) await mkdir(displacedDir, { mode: 0o700 });
      for (const path of changes) {
        const before = recovery.stats.get(path);
        const replacement = replacements.get(path);
        const parent = await openParent(repo.root, path, replacement !== undefined);
        try {
          if (!sameFile(before, await stat(parent.path))) throw new Error("Worktree changed during rollback");
          if (before) {
            const saved = join(displacedDir, path);
            await mkdir(dirname(saved), { recursive: true, mode: 0o700 });
            await rename(parent.path, saved);
            displaced.set(path, saved);
            if (!sameFile(before, await stat(saved), true)) throw new Error("Worktree changed during rollback");
          }
          // Never overwrite an entry recreated by another writer.
          if (replacement) {
            await link(replacement, parent.path);
            await unlink(replacement);
          }
        } finally {
          await parent.handle?.close();
        }
      }
      for (const [path, saved] of displaced) {
        if (!sameFile(recovery.stats.get(path), await stat(saved), true)) {
          throw new Error("An open file changed during rollback");
        }
      }
      await verifyBase(repo, recovery.index);
      await rename(restored, join(repo.dir, "index"));
    } catch (error) {
      const saved = displaced.size ? ` Displaced files are under .git/shieldmcp-displaced-${recovery.id}.` : "";
      throw new Error(`Rollback stopped. Recovery checkpoint: ${recovery.id}.${saved} Check the worktree before retrying.`, { cause: error });
    }
    try {
      await rm(displacedDir, { recursive: true, force: true });
    } catch (error) {
      throw new Error(`Rollback applied. Could not remove .git/shieldmcp-displaced-${recovery.id}. Recovery checkpoint: ${recovery.id}.`, { cause: error });
    }
    try {
      await prune(repo, retention, recovery.id);
    } catch (error) {
      throw new Error(`Rollback applied. Could not prune old checkpoints. Recovery checkpoint: ${recovery.id}.`, { cause: error });
    }
    return recovery.id;
  });
}
