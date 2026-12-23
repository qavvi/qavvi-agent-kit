// A worker holds its signers locally. Only the best full instruction set crosses threads.
import { setup, type Trial } from "./bench-local";
import { checkUnits, maxWorkerSamples } from "./bench-distribution";
import { parentPort, workerData } from "node:worker_threads";

if (parentPort && workerData?.job === "first-vector") {
  const { trial, slot } = await setup(workerData.snapshot);
  const stop = new Int32Array(workerData.stop);
  const count = Number(workerData.count);
  if (!Number.isSafeInteger(count) || count < 1 || count > maxWorkerSamples)
    throw new Error("Invalid worker sample size");
  const samples = new Uint32Array(count);
  const validUntil = slot + 2400n;
  const start = performance.now();
  let best: Trial | undefined;
  let sum = 0,
    max = 0;
  let completed = 0;
  for (let i = 1; i <= count; i++) {
    const result = await trial(
      validUntil + BigInt(Math.floor((performance.now() - start) / 400)),
    );
    checkUnits(result.units);
    samples[completed++] = result.units;
    sum += result.units;
    max = Math.max(max, result.units);
    if (!best || result.units < best.units) {
      best = result;
      parentPort.postMessage({ type: "best", i, result });
    }
    if (i % 5000 === 0) parentPort.postMessage({ type: "progress", i });
    if (Atomics.load(stop, 0) || performance.now() - start > 420_000) break;
  }
  parentPort.postMessage({
    type: "summary",
    count: completed,
    samples: samples.subarray(0, completed),
    sum,
    max,
    min: best!.units,
  });
}
