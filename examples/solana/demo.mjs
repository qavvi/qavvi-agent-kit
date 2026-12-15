// No RPC, model API, wallet, signing operation or funds. Use Node 24.22.1+.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSolanaWorker,
  createTransferMessage,
  reviewSolanaTransfer,
  verifySolanaCapsule,
  checkBeforeSigning,
} from "qavvi-agent-kit/solana";
import { openCapsuleStore } from "qavvi-agent-kit/solana/store";

const [file, ...rest] = process.argv.slice(2);
if (rest.length) throw Error("Usage: npm run capsules:demo -- [new-file.json]");
const policy = {
  genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
  maxLamports: "500000000",
};
const transfer = {
  sender: policy.sender,
  recipient: policy.recipient,
  lamports: "250000000",
  recentBlockhash: "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4",
  format: "v0",
};
const message = createTransferMessage(transfer);
const directory = mkdtempSync(join(tmpdir(), "qavvi-solana-demo-"));
const store = openCapsuleStore(join(directory, "challenges.sqlite"));
const seed = randomBytes(32);
const worker = await createSolanaWorker({ seed, policy });
seed.fill(0);
try {
  // In a real wallet distribute this pin independently from your transport.
  const workerPin = worker.fingerprint;
  const challenge = store.issue();
  const { capsule, opening } = await reviewSolanaTransfer({
    message,
    policy,
    challenge,
    workerPin,
    transport: worker,
  });
  const { reviewId } = await verifySolanaCapsule({ capsule, workerPin });
  console.log(
    "Offline example using synthetic data. No wallet or live network.",
  );
  console.log("Worker pin", workerPin);
  console.log("Signed Capsule verified", reviewId);
  if (file) {
    writeFileSync(file, JSON.stringify(capsule, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    console.log(
      "Saved signed evidence only. Verify it with the pin printed above.",
    );
  }

  // Test doubles for this simulation only. A real wallet uses its own RPC
  // connection and shows actual decoded transfer details for user consent.
  const simulation = {
    capsule,
    opening,
    challenge,
    workerPin,
    policy,
    consume: store.consume,
    connection: {
      getGenesisHash: async () => policy.genesisHash,
      isBlockhashValid: async (blockhash) => ({
        value: blockhash === transfer.recentBlockhash,
      }),
    },
    confirm: ({ transfer: t }) =>
      t.lamports === transfer.lamports && t.recipient === transfer.recipient,
  };
  async function expectBlocked(candidate, reason) {
    try {
      await checkBeforeSigning({ ...simulation, message: candidate });
    } catch (error) {
      if (!reason.test(error.message)) throw error;
      console.log("Blocked.", error.message);
      return;
    }
    throw Error("A change or replay was accepted.");
  }
  await expectBlocked(
    createTransferMessage({ ...transfer, lamports: "250000001" }),
    /differs/,
  );
  const checked = await checkBeforeSigning({ ...simulation, message });
  console.log(
    "Matched once.",
    checked.transfer.lamports,
    "lamports. No transaction signed or sent.",
  );
  await expectBlocked(message, /already used/);
} finally {
  worker.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
