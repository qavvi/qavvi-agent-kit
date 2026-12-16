// Synthetic payment only. No wallet, signing key, real RPC or broadcast.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  checkBeforeSigning,
  createTransferMessage,
} from "qavvi-agent-kit/solana";
import { reviewHostedTransaction } from "qavvi-agent-kit/solana/hosted";
import { openCapsuleStore } from "qavvi-agent-kit/solana/store";

// Wallet configuration from a trusted source, independent of agent output.
const workerPin =
  "55c760148ce2f84084d3dce6fc8687c00cc9ce1a8e000ca2d333168e828ec56d";
const policy = Object.freeze({
  genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
  maxLamports: "1000",
});

// The untrusted agent supplies only unsigned message bytes.
const blockhash = "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4";
const proposal = (lamports) =>
  createTransferMessage({
    sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
    recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
    recentBlockhash: blockhash,
    lamports,
  });

export async function runAgentGuard({ workerPin, fetch }) {
  assert.equal(typeof fetch, "function", "Choose a transport explicitly.");
  const dir = mkdtempSync(join(tmpdir(), "qavvi-agent-guard-"));
  let store;
  try {
    store = openCapsuleStore(join(dir, "wallet.sqlite"));
    const challenge = store.issue();
    const message = proposal("500");
    const proof = await reviewHostedTransaction({
      message,
      policy,
      workerPin,
      challenge,
      fetch,
    });

    // Simulated RPC and consent for this fixture only.
    let prompts = 0;
    const check = (candidate) =>
      checkBeforeSigning({
        ...proof,
        message: candidate,
        policy,
        workerPin,
        challenge,
        consume: store.consume,
        connection: {
          getGenesisHash: async () => policy.genesisHash,
          isBlockhashValid: async (hash) => ({ value: hash === blockhash }),
        },
        confirm({ transfer }) {
          prompts++;
          return (
            transfer.recipient === policy.recipient &&
            transfer.lamports === "500"
          );
        },
      });

    // Both amounts are within policy. The signed commitment covers exact bytes.
    await assert.rejects(
      check(proposal("501")),
      /differs from the reviewed Capsule/,
    );
    assert.equal(prompts, 0);
    const accepted = await check(message);
    assert.deepEqual(accepted.message, message);
    assert.equal(prompts, 1);
    // The SDK claims the challenge after confirmation. Replay may prompt again.
    await assert.rejects(check(message), /already used/);
    return accepted.transfer.lamports;
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  if (process.argv.length !== 3 || process.argv[2] !== "--hosted") {
    console.error(
      "To send a synthetic review to Qavvi, run node examples/solana/agent-guard.mjs --hosted",
    );
    process.exitCode = 1;
  } else {
    console.log("Hosted software review with simulated RPC and consent.");
    const amount = await runAgentGuard({ workerPin, fetch: globalThis.fetch });
    console.log("Blocked 501 lamports before approval.");
    console.log("Matched", amount, "lamports once. Blocked replay.");
    console.log("No transaction signed or sent.");
  }
}
