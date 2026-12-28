import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { mainnetGenesis } from "../../src/capsules/devnet-rpc.js";
import { deriveMlDsa44Address } from "../../src/capsules/typed-signers.js";
import {
  archivedEdgenetContext as context,
  checkSigningProfile,
} from "./signing-profile.mjs";

const dual = readFileSync(
  new URL("./fixtures/edgenet_settlement.bin", import.meta.url),
);

test("the archived PQ402 transaction meets only the signing policy", () => {
  assert.deepEqual(checkSigningProfile(dual, context), {
    scope: "transaction-signing",
    ok: true,
    reason: null,
    signaturesVerified: true,
    allMlDsa44: true,
    feePayerScheme: "ML-DSA-44",
    signerCount: 2,
    messageSha256:
      "8547856968b6ef1355bac0400b48059ee488315b37404336abfcf5c8d61396b4",
    networkVerified: false,
    finalityVerified: false,
    settlementVerified: false,
  });
});

test("a changed signer, a truncated wire or a claimed inspection fails closed", () => {
  for (const index of [164 + 3734 - 1, dual.length - 1]) {
    const changed = Buffer.from(dual);
    changed[index] ^= 1;
    const result = checkSigningProfile(changed, context);
    assert.equal(result.ok, false);
    assert.equal(result.signaturesVerified, false);
  }
  for (const input of [
    dual.subarray(0, 164),
    checkSigningProfile(dual, context),
  ])
    assert.equal(
      checkSigningProfile(input, context).reason,
      "invalid_transaction",
    );
});

test("valid mixed signatures fail with either scheme paying the fee", () => {
  // Synthetic keys and lifetime, using the archived two-signer message layout.
  const ed = Buffer.alloc(32, 1);
  const { publicKey, secretKey } = ml_dsa44.keygen(Buffer.alloc(32, 2));
  const { address, bump } = deriveMlDsa44Address(publicKey);
  const ml = bs58.decode(address);
  const lifetime = Buffer.alloc(32, 3);
  for (const edFirst of [true, false]) {
    const message = Buffer.from(dual.subarray(0, 164));
    message.set(lifetime, 8);
    message.set(ed25519.getPublicKey(ed), edFirst ? 42 : 74);
    message.set(ml, edFirst ? 74 : 42);
    const classical = Buffer.concat([Buffer.of(0), ed25519.sign(message, ed)]);
    const lattice = Buffer.concat([
      Buffer.of(1, bump),
      publicKey,
      ml_dsa44.sign(message, secretKey, { context: ml, extraEntropy: false }),
    ]);
    const signatures = edFirst ? [classical, lattice] : [lattice, classical];
    const result = checkSigningProfile(
      Buffer.concat([message, ...signatures]),
      {
        ...context,
        recentBlockhash: bs58.encode(lifetime),
      },
    );
    assert.equal(result.signaturesVerified, true);
    assert.equal(result.feePayerScheme, edFirst ? "Ed25519" : "ML-DSA-44");
    assert.equal(result.allMlDsa44, false);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "requires_ml_dsa_44");
  }
});

test("wrong network context and all native mainnet requests fail closed", () => {
  for (const settings of [
    undefined,
    { ...context, network: "devnet" },
    { ...context, genesisHash: mainnetGenesis },
    { ...context, recentBlockhash: mainnetGenesis },
    { ...context, requireNativeMainnet: "false" },
    { ...context, mainnetEnabled: true },
  ])
    assert.equal(checkSigningProfile(dual, settings).ok, false);
  const strict = { ...context, requireNativeMainnet: true };
  assert.equal(
    checkSigningProfile(dual, strict).reason,
    "native_mainnet_required",
  );
  for (const requireNativeMainnet of [false, true]) {
    const mainnet = {
      ...context,
      network: "mainnet",
      genesisHash: mainnetGenesis,
      requireNativeMainnet,
    };
    const result = checkSigningProfile(dual, mainnet);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "native_mainnet_unsupported");
  }
});
