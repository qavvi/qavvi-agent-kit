import { createLocalWorker } from "./worker.mjs";

process.umask(0o077);
const env = process.env;
const port = Number(env.PORT ?? 8787);
const llamaPort = Number(env.QAVVI_LLAMA_PORT ?? 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535 || port === llamaPort)
  throw Error("Choose valid, separate worker and llama-server ports.");
if (!/^[a-fA-F0-9]{64}$/.test(env.QAVVI_SEALED_SEED ?? ""))
  throw Error("Set QAVVI_SEALED_SEED to a private 32-byte hex value.");
const seed = Buffer.from(env.QAVVI_SEALED_SEED, "hex");
delete env.QAVVI_SEALED_SEED;
const { server, fingerprint } = await createLocalWorker({
  seed,
  model: env.QAVVI_MODEL,
  llamaPort,
  replayFile: env.QAVVI_REPLAY_FILE,
});
seed.fill(0);
server.listen(port, "127.0.0.1", () => {
  console.log("Worker fingerprint", fingerprint);
  console.log(
    "Self-hosted endpoint",
    "http://127.0.0.1:" + port + "/api/sealed/v1",
  );
});
for (const event of ["SIGTERM", "SIGINT"])
  process.once(event, () => server.close());
