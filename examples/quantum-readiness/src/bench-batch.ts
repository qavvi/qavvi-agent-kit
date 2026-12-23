import { Worker } from "node:worker_threads";
import { snapshot, type Trial } from "./bench-local";
import {
  distribution,
  workerSizes,
  type SampleSummary,
} from "./bench-distribution";

export async function runBatch(
  count: number,
  parallel: number,
  beat = 0,
  personalScore?: number,
) {
  const sizes = workerSizes(count, parallel, personalScore);
  const threads: Worker[] = [];
  const progress = Array<number>(parallel).fill(0);
  const completed = () => progress.reduce((s, n) => s + n, 0);
  let best: Trial | undefined;
  const start = Date.now();
  const state = await snapshot();
  const stop = new Int32Array(new SharedArrayBuffer(4));
  const jobs = sizes.map(async (size, index) => {
    return new Promise<SampleSummary>((resolve, reject) => {
      const thread = new Worker(new URL("./bench-worker.ts", import.meta.url), {
        workerData: {
          job: "first-vector",
          count: size,
          snapshot: state,
          stop: stop.buffer,
        },
      });
      threads.push(thread);
      thread.on("error", reject);
      thread.on("exit", () =>
        reject(new Error("Worker exited before reporting results")),
      );
      thread.on("message", (data) => {
        if (data.type === "summary") {
          progress[index] = data.count;
          resolve(data);
          return;
        }
        progress[index] = data.i;
        if (data.type === "best" && (!best || data.result.units < best.units)) {
          best = data.result as Trial;
          if (best.units < beat) Atomics.store(stop, 0, 1);
          console.log(
            "New local low",
            best.units,
            "CU at",
            completed(),
            "reported runs",
          );
        }
        if (data.type === "progress" && index === 0)
          console.log("Local progress", completed(), "/", count);
      });
    });
  });
  try {
    const results = await Promise.all(jobs);
    const summary = distribution(results, count, personalScore);
    const selected = best as Trial | undefined;
    if (
      !selected ||
      selected.units !== summary.min ||
      completed() > count ||
      completed() !== summary.count
    ) {
      throw new Error("Incomplete or inconsistent worker results");
    }
    const stats = {
      ...summary,
      requested: count,
      parallel,
      ms: Date.now() - start,
      slot: String(state.snap.context.slot),
      deployments: state.programs.map((p) => String(p.slot)),
    };
    console.log("Local results", JSON.stringify(stats));
    return { best: selected, stats };
  } finally {
    Atomics.store(stop, 0, 1);
    for (const thread of threads)
      if (thread.threadId > 0) void thread.terminate();
  }
}
