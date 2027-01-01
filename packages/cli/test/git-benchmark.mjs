import { performance } from "node:perf_hooks";
import { createCheckpoint, rollback } from "../dist/git/index.js";
import { disposableRepo } from "./git-fixture.mjs";

const { root, git, write, dispose } = disposableRepo();
const samples = { checkpoint: [], rollback: [] };
try {
  for (let file = 0; file < 40; file++) write(`file-${file}`, "fixture\n".repeat(100));
  git("add", ".");
  git("commit", "-qm", "benchmark fixture");
  for (let run = 0; run < 30; run++) {
    write("tracked", "before\n");
    write("untracked", "before\n");
    let start = performance.now();
    const id = await createCheckpoint(root, 5);
    samples.checkpoint.push(performance.now() - start);
    write("tracked", "after\n");
    write("untracked", "after\n");
    start = performance.now();
    await rollback(root, id, 5, true);
    samples.rollback.push(performance.now() - start);
  }
  for (const [name, times] of Object.entries(samples)) {
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * 0.95) - 1];
    console.log(`${name} p95 ${p95.toFixed(1)} ms (target <= 300 ms, n=${times.length})`);
    if (p95 > 300) process.exitCode = 1;
  }
} finally {
  dispose();
}
