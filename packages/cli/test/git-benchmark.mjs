import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createCheckpoint, rollback } from "../dist/git/index.js";
import { disposableRepo } from "./git-fixture.mjs";

async function measure({ label, files, edits, runs, budget }) {
  const { root, git, write, dispose } = disposableRepo();
  const samples = { checkpoint: [], rollback: [] };
  try {
    for (let file = 0; file < files; file++) write(`file-${file}`, "fixture\n".repeat(100));
    git("add", ".");
    git("commit", "-qm", "benchmark fixture");
    const base = git("rev-parse", "HEAD");
    const paths = ["tracked", "untracked", ...Array.from({ length: edits - 2 }, (_, i) => `file-${i}`)];
    for (let run = -3; run < runs; run++) {
      for (const path of paths) write(path, "before\n");
      let start = performance.now();
      const id = await createCheckpoint(root, 5);
      const checkpointMs = performance.now() - start;
      for (const path of paths) write(path, "after\n");
      start = performance.now();
      await rollback(root, id, 5, true);
      const rollbackMs = performance.now() - start;
      if (run >= 0) {
        samples.checkpoint.push(checkpointMs);
        samples.rollback.push(rollbackMs);
      }
      for (const path of paths) assert.equal(readFileSync(join(root, path), "utf8"), "before\n");
      assert.equal(git("rev-parse", "HEAD"), base);
    }
    for (const [name, times] of Object.entries(samples)) {
      times.sort((a, b) => a - b);
      const p95 = times[Math.ceil(times.length * 0.95) - 1];
      console.log(`${label} ${name} p95 ${p95.toFixed(1)} ms (n=${times.length}, tracked=${files + 2}, edits=${edits}${budget ? `, target <= ${budget} ms` : ""})`);
      if (budget && p95 > budget) process.exitCode = 1;
    }
  } finally {
    dispose();
  }
}

await measure({ label: "small", files: 40, edits: 2, runs: 30, budget: 300 });
await measure({ label: "larger", files: 250, edits: 18, runs: 30 });
