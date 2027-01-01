# Git checkpoints

`createCheckpoint(cwd, retention)` returns an ID under `refs/shieldmcp/cp-*`. A shadow commit holds the raw worktree bytes. Its metadata parent retains the staged tree and exact Git index. Isolated indexes provide the trees without changing the live index. Git commands receive argument arrays.

`rollback(cwd, id, retention, true)` requires confirmation, the original branch and HEAD, and a recovery checkpoint. It preflights paths, replaces changed regular files, then installs the saved index atomically. It leaves HEAD, branch history, the stash and unrelated ignored files in place. Successfully completed operations prune old refs. A failed rollback preserves the recovery ref and reports its ID. Inspect the worktree before retrying a failed rollback, since restoring multiple files is not atomic. Avoid other worktree writers during rollback.

Supported repositories have a standard case-sensitive Unix worktree, a committed branch, a regular index, and regular files on checkpointed paths. Linked worktrees, split or sparse indexes, submodules in the index, symlinks, hard links, merge/rebase states and file/directory collisions can be rejected. Checkpoints preserve Git file modes and content. Filesystem ownership, extended attributes, empty directories and non-Git permission bits are outside the snapshot. Hidden refs and Git objects are local data that can contain confidential file contents. Ref pruning marks history eligible for normal Git garbage collection and does not securely delete objects.

Run `npx vitest run packages/cli/test/git.test.ts` and `npm run build && node packages/cli/test/git-benchmark.mjs`. The benchmark runs 30 restore cycles over 42 tracked files and one untracked file. Latency depends on the repository and filesystem.
