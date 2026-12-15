// Only the setup command downloads public weights. Reject all network fetches
// in this isolated process before importing the speech model runtime.
globalThis.fetch = () => {
  throw Error("Downloads disabled.");
};
process.once("disconnect", () => process.exit(0));
const { env, pipeline, InterruptableStoppingCriteria } = await import(
  "@huggingface/transformers"
);
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.useFSCache = false;
env.useBrowserCache = false;

let model, interrupt;
process.on("message", async ({ dir, stop, data }) => {
  if (stop) {
    interrupt?.interrupt();
    return;
  }
  try {
    if (dir && !model) {
      model = await pipeline("automatic-speech-recognition", dir, {
        local_files_only: true,
        device: "cpu",
        dtype: "q8",
        session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
      });
      process.send({ status: "ready" });
      return;
    }
    if (!model || interrupt || !(data instanceof Float32Array)) throw Error();
    interrupt = new InterruptableStoppingCriteria();
    const result = await model(data, {
      max_new_tokens: 224,
      stopping_criteria: interrupt,
    });
    if (typeof result.text !== "string" || result.text.length > 8192)
      throw Error();
    process.send({ status: "ok", text: result.text.trim() });
  } catch {
    process.send({ status: "failed" });
  } finally {
    data?.fill(0);
    interrupt = undefined;
  }
});
