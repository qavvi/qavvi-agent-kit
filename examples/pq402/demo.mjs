import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyFixtures } from "./benchmark.mjs";
import {
  checkSigningProfile,
  archivedEdgenetContext,
} from "./signing-profile.mjs";
import { verifyMerchantProof, verifySoftwareExample } from "./proof.mjs";
import { runLab } from "./lab.mjs";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--hardware"))
  throw Error("Run node demo.mjs [--hardware]");
const hardware = args.includes("--hardware");
const archive = verifyFixtures().find((item) => item.signerCount === 2);
const bytes = readFileSync(
  new URL("./fixtures/edgenet_settlement.bin", import.meta.url),
);
const native = checkSigningProfile(bytes, archivedEdgenetContext);
assert.ok(native.ok && native.messageSha256 === archive.messageSha256);
const strict = checkSigningProfile(bytes, {
  ...archivedEdgenetContext,
  requireNativeMainnet: true,
});
assert.equal(strict.reason, "native_mainnet_required");
console.log("Qavvi / PQ402    Transaction signing");
console.log(
  "Edgenet          Both SDKs verified payer and fee payer (ML-DSA-44)",
);
console.log("                 " + archive.transactionId);
console.log("                 Both SDKs rejected each altered signature");
console.log("Native mainnet   Edgenet proof refused");

let walletCalls = 0;
const onWallet = () => walletCalls++;
await assert.rejects(
  runLab({ requireNativeMainnet: true, onWallet }),
  /No Bridge fallback/,
);
await assert.rejects(runLab({ feeLimit: "5999", onWallet }), /Fee ceiling/);
await assert.rejects(runLab({ perCall: "9999", onWallet }), /Per-call/);
assert.equal(walletCalls, 0);
console.log(
  "Agent policy     Bridge fallback, excess fee and overspend refused",
);
console.log("                 0 wallet calls on refused requests");
console.log(
  "\nBridge lab       Disposable keys and simulated facilitator. No broadcast.",
);
console.log(
  hardware
    ? "Review           Live Qavvi Intel TDX, synthetic terms"
    : "Review           Local software only",
);
const cases = hardware
  ? [
      ["SOL", false],
      ["USDC", false],
    ]
  : [
      ["SOL", false],
      ["SOL", true],
      ["USDC", false],
      ["USDC", true],
    ];
for (const [asset, split] of cases) {
  const { proof, invoice, softwarePin } = await runLab({
    asset,
    split,
    hardware,
  });
  const verify = () =>
    hardware
      ? verifyMerchantProof(proof, invoice)
      : verifySoftwareExample(proof, invoice, softwarePin);
  const result = await verify();
  assert.equal(result.hardwareVerified, hardware);
  assert.ok(
    result.exactWireVerified &&
      !result.postQuantumTransaction &&
      !result.authorizesCredit,
  );
  proof.signedTransaction[1] ^= 1;
  await assert.rejects(verify(), /payer signature/);
  const label = asset + (split ? " split" : "");
  console.log(
    label.padEnd(17) +
      result.verifiedReviews +
      " verified review(s), exact bytes checked, altered signature refused",
  );
}
console.log("ML-DSA-65        Authorization, Capsule review and receipt");
console.log("Ed25519          Wallet transfer signature");
console.log("Settlement       Unverified. No finality check or credit issued.");
