import { replayPublicPayment } from "./proof.mjs";

const args = process.argv.slice(2);
try {
  const report = await replayPublicPayment(args);
  console.log(JSON.stringify(report, null, 2));
} catch {
  console.error(args.length === 0 ? "PQPay archive verification failed."
    : args.length === 1 && args[0] === "--live"
      ? "Could not match the proof to this Edgenet cluster. Check the archive offline with npm run proof."
      : "Usage: node replay.mjs [--live]");
  process.exitCode = 1;
}
