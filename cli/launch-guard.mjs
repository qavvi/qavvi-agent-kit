#!/usr/bin/env node
// Offline packet rehearsal with deterministic public keys. No network calls.
import { realpathSync } from "node:fs";
import {
  verifyPurchaseFiles,
  verifyPurchaseSnapshotFiles,
  verifyTimedPurchaseSnapshotFiles,
} from "./guarded-report.mjs";
import { pathToFileURL } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import bs58 from "bs58";
import { deriveMlDsa44Address } from "../src/capsules/typed-signers.js";
import { inspectReadiness } from "../src/capsules/readiness-inspect.js";
import {
  launchGuardToken2022,
  initializeLaunchGuard,
  launchGuardQueueDigest,
  queueLaunchGuard,
  verifyLaunchGuardQueue,
  executeLaunchGuard,
  launchGuardComputeBudget,
  buildGuardedSale,
  verifyGuardedSale,
  guardedSaleV2Challenge,
  assembleGuardedSaleV2,
  verifyGuardedSaleV2,
} from "../src/launch-guard-sdk.mjs";
const seed = (label) =>
  sha256(Buffer.from("Qavvi public test packet only " + label));
const ed = (label) => bs58.encode(ed25519.getPublicKey(seed(label)));
const byte = (...args) => Uint8Array.of(...args);
const length = (n) => (n < 128 ? byte(n) : byte((n & 127) | 128, n >>> 7));
const blockhash = bs58.encode(seed("lifetime"));

// Compile one guard operation per legacy transaction, with an independent
// payer for rent/fees. Include the compute limit where it is necessary.
function packet(instruction, budget) {
  const ixs = budget
    ? [launchGuardComputeBudget(budget), instruction]
    : [instruction];
  const payer = ed("payer"),
    creator = ed("creator");
  const auth = instruction.keys.find((k) => k.signer);
  if (auth && auth.address !== creator)
    throw Error("Unexpected fixture signer.");
  const signed = auth ? [payer, creator] : [payer];
  const writes = instruction.keys
    .filter((k) => k.writable && !k.signer)
    .map((k) => k.address);
  const reads = [
    ...instruction.keys
      .filter((k) => !k.writable && !k.signer)
      .map((k) => k.address),
    ...ixs.map((ix) => ix.program),
  ];
  const keys = [...signed, ...writes, ...reads];
  if (new Set(keys).size !== keys.length)
    throw Error("Unexpected account overlap.");
  const message = concatBytes(
    byte(
      signed.length,
      auth && !auth.writable ? 1 : 0,
      reads.length,
      keys.length,
    ),
    ...keys.map((key) => bs58.decode(key)),
    bs58.decode(blockhash),
    byte(ixs.length),
    ...ixs.map((ix) =>
      concatBytes(
        byte(
          keys.indexOf(ix.program),
          ix.keys.length,
          ...ix.keys.map((k) => keys.indexOf(k.address)),
        ),
        length(ix.data.length),
        ix.data,
      ),
    ),
  );
  return concatBytes(
    byte(signed.length),
    ...signed.map((_, i) =>
      ed25519.sign(message, seed(i ? "creator" : "payer")),
    ),
    message,
  );
}

function size(wire) {
  const info = inspectReadiness(wire);
  const limit = info.version === 2 ? 8192 : 1232;
  if (info.wireBytes > limit) throw Error("Transaction size exceeded.");
  return {
    bytes: info.wireBytes,
    freeBytes: limit - info.wireBytes,
    signaturesVerified: info.signaturesVerified,
  };
}

export function rehearseLaunchGuard(extended = false) {
  const project = ml_dsa44.keygen(seed("project"));
  const policy = {
    creator: ed("creator"),
    mint: ed("mint"),
    publicKey: project.publicKey,
    unlockAt: 1800000000,
    noticeSeconds: 86400,
    capAmount: "5000000",
    ...(extended ? { tokenProgram: launchGuardToken2022 } : {}),
  };
  const condition = {
    slot: 1000,
    validUntilSlot: 1150,
    minLocked: "50000000",
    expectedNonce: "0",
    requireNoPending: true,
    horizonSeconds: 3600,
  };
  const withdrawal = {
    slot: 1000,
    validUntilSlot: 1150,
    nonce: "0",
    amount: "5000000",
  };
  const approval = ml_dsa44.sign(
    launchGuardQueueDigest(policy, withdrawal),
    project.secretKey,
    { extraEntropy: false },
  );
  const setup = initializeLaunchGuard(policy);
  const queue = queueLaunchGuard(policy, withdrawal, approval);
  verifyLaunchGuardQueue(policy, withdrawal, queue);
  const measurements = [
    ...setup,
    ...queue,
    executeLaunchGuard(policy, "1"),
  ].map((ix, index) => {
    const operation = [
      "initialize",
      "key 1",
      "key 2",
      "grow",
      "prepare",
      "proof 1",
      "proof 2",
      "proof 3",
      "proof 4",
      "queue",
      "execute",
    ][index];
    const wire = packet(
      ix,
      operation === "prepare" || operation === "queue" ? operation : undefined,
    );
    return { operation, ...size(wire) };
  });
  const terms = {
    blockhash,
    buyer: ed("buyer"),
    seller: ed("seller"),
    lamports: "20000000",
    amount: "1000000",
    decimals: 6,
  };
  const classic = buildGuardedSale(policy, condition, terms);
  classic.set(ed25519.sign(classic.subarray(129), seed("buyer")), 1);
  classic.set(ed25519.sign(classic.subarray(129), seed("seller")), 65);
  verifyGuardedSale(policy, condition, terms, classic);
  const buyer = ml_dsa44.keygen(seed("v2 buyer")),
    seller = ml_dsa44.keygen(seed("v2 seller"));
  const keys = { buyer: buyer.publicKey, seller: seller.publicKey };
  const typedTerms = {
    ...terms,
    buyer: deriveMlDsa44Address(keys.buyer).address,
    seller: deriveMlDsa44Address(keys.seller).address,
  };
  const { message, buyerContext, sellerContext } = guardedSaleV2Challenge(
    policy,
    condition,
    typedTerms,
    keys,
  );
  const signatures = {
    buyer: ml_dsa44.sign(message, buyer.secretKey, {
      context: buyerContext,
      extraEntropy: false,
    }),
    seller: ml_dsa44.sign(message, seller.secretKey, {
      context: sellerContext,
      extraEntropy: false,
    }),
  };
  const typed = assembleGuardedSaleV2(
    policy,
    condition,
    typedTerms,
    keys,
    signatures,
  );
  verifyGuardedSaleV2(policy, condition, typedTerms, keys, typed);
  const projected = inspectReadiness(classic).projection.wireBytes;
  if (projected !== typed.length)
    throw Error("Mismatch between projection and serialization.");
  const report = {
    synthetic: true,
    executionVerified: false,
    token: extended ? "Token-2022" : "SPL Token",
    measurements,
    largestAdministrationPacket: Math.max(
      ...measurements.map((row) => row.bytes),
    ),
    legacySale: size(classic),
    typedSale: {
      ...size(typed),
      projected,
      mlDsa44: inspectReadiness(typed).mlDsa44,
    },
  };
  return {
    report,
    policy,
    condition,
    terms,
    classic,
    typedTerms,
    keys,
    typed,
    signatures,
  };
}

if (
  process.argv[1] &&
  process.argv[1] !== "-" &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const [command, ...args] = process.argv.slice(2);
  const snapshot = command === "verify-snapshot";
  const required = snapshot ? 6 : 3;
  const flag = args.indexOf("--result-sha256");
  const timed = args.indexOf("--require-block-time");
  const valid = timed === -1
    ? (flag === -1 && args.length === required) ||
      (flag === required && args.length === required + 2)
    : snapshot && flag === required && timed === required + 2 && args.length === timed + 1;
  if ((snapshot || command === "verify") && valid) {
    try {
      let verify = snapshot ? verifyPurchaseSnapshotFiles : verifyPurchaseFiles;
      if (timed !== -1) {
        args.pop();
        verify = verifyTimedPurchaseSnapshotFiles;
      }
      if (flag !== -1) args.splice(flag, 1);
      console.log(JSON.stringify(verify(...args), null, 2));
    } catch {
      console.error(
        snapshot
          ? "Could not verify the guarded purchase snapshot. Check the order, report, snapshot and independent pins."
          : "Could not verify the guarded purchase. Check the pinned order, signed packet and balance report.",
      );
      process.exitCode = 1;
    }
  } else if (command !== "--demo" || args.length !== 0) {
    console.error(
        "Usage: qavvi-launch-guard --demo | verify order.json result.json order-sha256 [--result-sha256 HEX] | verify-snapshot order.json result.json order-sha256 snapshot.json snapshot-sha256 program-sha256 [--result-sha256 HEX [--require-block-time]]",
    );
    process.exitCode = 1;
  } else {
    console.log(
      JSON.stringify(
        [false, true].map((extended) => rehearseLaunchGuard(extended).report),
        null,
        2,
      ),
    );
  }
}
