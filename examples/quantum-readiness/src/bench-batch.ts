import { Worker } from "node:worker_threads";
import { snapshot, type Trial } from "./bench-local";

type Summary = {
  count: number;
  sum: number;
  max: number;
  min: number;
};
export async function runBatch(count: number, parallel: number, beat = 0) {
  if (
    !Number.isSafeInteger(parallel) ||
    parallel < 1 ||
    parallel > 4 ||
    !Number.isSafeInteger(count) ||
    count < parallel ||
    count > parallel * 100_000
  )
    throw new Error(
      "Use one to four workers and at most 100,000 simulations per worker",
    );
  const threads: Worker[] = [];
  const progress = Array<number>(parallel).fill(0);
  const completed = () => progress.reduce((s, n) => s + n, 0);
  let best: Trial | undefined;
  const start = Date.now();
  const state = await snapshot();
  const stop = new Int32Array(new SharedArrayBuffer(4));
  const jobs = progress.map(async (_, index) => {
    const size =
      Math.floor(count / parallel) + Number(index < count % parallel);
    return new Promise<Summary>((resolve, reject) => {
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
    if (
      !best ||
      completed() > count ||
      results.some((r) => !Number.isSafeInteger(r.count) || r.count < 1)
    ) {
      throw new Error("Incomplete or inconsistent worker results");
    }
    const stats = {
      count: completed(),
      requested: count,
      parallel,
      min: Math.min(...results.map((r) => r.min)),
      max: Math.max(...results.map((r) => r.max)),
      mean: Number(
        (results.reduce((s, r) => s + r.sum, 0) / completed()).toFixed(2),
      ),
      ms: Date.now() - start,
      slot: String(state.snap.context.slot),
      deployments: state.programs.map((p) => String(p.slot)),
    };
    console.log("Local results", JSON.stringify(stats));
    return { best: best as Trial, stats };
  } finally {
    Atomics.store(stop, 0, 1);
    for (const thread of threads)
      if (thread.threadId > 0) void thread.terminate();
  }
}
