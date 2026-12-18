// CI-only public test vectors for a second, distinctly addressed build.
// No key from a user, wallet, deployment or environment is accepted.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  actionPlan,
  buildVaultMessage,
  pilotProgram,
  usdc,
} from "../src/capsules/vault-instructions.js";
import { fixtureId } from "../src/capsules/vault-preview.js";
const dir = process.argv[2];
if (
  !dir ||
  (process.argv.length !== 3 &&
    (process.argv.length !== 4 || process.argv[3] !== "--fixture"))
)
  throw Error("Expected a new test directory.");
mkdirSync(dir);
const { publicKey, secretKey } = ml_dsa44.keygen(
  sha256(Buffer.from("Qavvi public fixture only. Never fund.")),
);
const programId = process.argv[3] ? fixtureId : pilotProgram;
const recipient = JSON.parse(
  readFileSync(new URL("../tests/fixtures/vault-exit.json", import.meta.url)),
).recipient;
const slot = 1000;
try {
  for (const [name, extra] of [
    ["swap", { action: "swap", amountIn: "500000", minimumAmountOut: "27500" }],
    ["withdraw", { action: "withdraw", mint: usdc, amountOut: "15000" }],
    ["exit", { action: "exit" }],
    [
      "collect",
      { action: "withdraw", mint: usdc, amountOut: "28142", nonce: "1" },
    ],
    ["retire", { action: "exit", nonce: "2" }],
  ]) {
    const expected = {
      programId,
      publicKey,
      nonce: "0",
      slot,
      validUntilSlot: 1090,
      feePayer: recipient,
      ...extra,
    };
    const plan = actionPlan(expected);
    const signature = ml_dsa44.sign(plan.digest, secretKey, {
      extraEntropy: false,
    });
    const { digest } = buildVaultMessage(expected, signature, programId);
    writeFileSync(
      join(dir, "vault-" + name + ".json"),
      JSON.stringify({
        programId,
        publicKey: Buffer.from(publicKey).toString("base64"),
        recipient,
        slot,
        digest,
        accounts: plan.accounts,
        data: Buffer.concat([plan.header, signature]).toString("base64"),
      }),
      { flag: "wx" },
    );
  }
} finally {
  secretKey.fill(0);
}
console.log(programId);
