// Opt-in live check. Only synthetic addresses and a devnet blockhash are used.
// This process has no wallet, signing callback, bearer or submission path.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capsuleHttpTransport } from "qavvi-agent-kit/solana/http";
import { openCapsuleStore } from "qavvi-agent-kit/solana/store";
import { createTdxVerifier } from "qavvi-agent-kit/solana/tdx";
import { runDevnet } from "../../src/capsules/devnet-run.js";
import { genesis } from "../../src/capsules/devnet-rpc.js";

// The relay cannot supply its own identity. Audit this checkout before use.
const workerPin =
  "eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3";
const path = new URL(
  `../../docs/tdx/qavvi-tdx-measurements-${workerPin}.json`,
  import.meta.url,
);
const measurements = JSON.parse(readFileSync(path, "utf8"));
const directory = mkdtempSync(join(tmpdir(), "qavvi-tdx-probe-"));
let store;
try {
  store = openCapsuleStore(join(directory, "challenges.sqlite"));
  await runDevnet({
    policy: {
      genesisHash: genesis,
      sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
      recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
      maxLamports: "1000000",
    },
    workerPin,
    store,
    transport: capsuleHttpTransport({
      url: "https://qavvi.xyz/api/solana/v1/tdx",
    }),
    verifyHardware: createTdxVerifier({ measurements }),
    walletPolicy: true,
    probeOnly: true,
  });
  console.log("Verified Intel TDX and the signed review for worker", workerPin);
  console.log("Detected a one-lamport change. Rejected challenge reuse.");
  console.log("No wallet connected. No transaction signed or submitted.");
} catch {
  console.error("Hardware probe failed. Check the network and the pinned release.");
  process.exitCode = 1;
} finally {
  store?.close();
  rmSync(directory, { recursive: true, force: true });
}
