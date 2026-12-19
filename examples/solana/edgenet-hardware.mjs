// Opt-in live probe. No signing, funding, token requests or submission.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  buildEdgenetTransfer,
  edgenetGenesis,
} from "../../src/capsules/edgenet.js";
import { deriveMlDsa44Address } from "../../src/capsules/typed-signers.js";
import {
  reviewWithQavvi,
  verifyWithQavvi,
} from "../../src/capsules/edgenet-review.js";
import { openCapsuleStore } from "../../src/capsules/store.js";

const dir = mkdtempSync(join(tmpdir(), "qavvi-edgenet-review-"));
let store;
try {
  store = openCapsuleStore(join(dir, "probe.sqlite"));
  const { publicKey, secretKey } = ml_dsa44.keygen();
  secretKey.fill(0);
  const { address: sender } = deriveMlDsa44Address(publicKey);
  const recipient = "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3";
  const policy = {
    sender,
    recipient,
    genesisHash: edgenetGenesis,
    maxLamports: "1000000",
  };
  const id = crypto.randomUUID();
  const response = await fetch("https://edgenet.solana.com", {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "getLatestBlockhash",
      params: [{ commitment: "confirmed" }],
    }),
  });
  const data = await response.json();
  assert.ok(
    response.ok && data?.id === id && data.jsonrpc === "2.0" && !data.error,
  );
  const blockhash = data.result.value.blockhash;
  const message = buildEdgenetTransfer({
    sender,
    recipient,
    blockhash,
    lamports: "1000000",
  });
  const { review, evidence } = JSON.parse(
    JSON.stringify(await reviewWithQavvi({ message, policy, store })),
  );
  assert.deepEqual(
    await verifyWithQavvi({ review, message, policy }),
    evidence,
  );
  const changed = buildEdgenetTransfer({
    sender,
    recipient,
    blockhash,
    lamports: "999999",
  });
  await assert.rejects(
    verifyWithQavvi({ review, message: changed, policy }),
    /challenge mismatch/,
  );
  assert.equal(store.consume(review.nonce, evidence.expiresAt), false);
  console.log(
    JSON.stringify(
      {
        ...evidence,
        network: "edgenet",
        jsonRoundTripVerified: true,
        nativeBytesBound: true,
        changedAmountRejected: true,
        replayRejected: true,
        signed: false,
        submitted: false,
      },
      null,
      2,
    ),
  );
} catch {
  console.error("Edgenet hardware probe failed.");
  process.exitCode = 1;
} finally {
  store?.close();
  rmSync(dir, { recursive: true, force: true });
}
