// Report both native activation checks, even if one RPC is unavailable.
// No private key or wallet needed. This command never submits a transaction.
import { inspectMigrationReadiness } from "../../src/capsules/migration.js";
if (process.argv.length !== 2) {
  console.error("This read-only check takes no arguments.");
  process.exitCode = 2;
} else {
  const networks = ["edgenet", "mainnet-beta"];
  const results = await Promise.allSettled(
    networks.map((network) => inspectMigrationReadiness({ network })),
  );
  const report = results.map((result, i) => {
    if (result.status === "fulfilled") return result.value;
    process.exitCode = 1;
    return {
      network: networks[i],
      status: "check-failed",
      canPlan: false,
      broadcastSupported: false,
    };
  });
  console.log(JSON.stringify(report, null, 2));
}
