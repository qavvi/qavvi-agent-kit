#!/usr/bin/env node
// Reproducible, entirely offline registration envelopes. Public test keys only.
import { realpathSync } from "node:fs";
import { readVoteJson, readPacket } from "./vote-input.mjs";
import { pathToFileURL } from "node:url";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { deriveMlDsa44Address } from "../src/capsules/typed-signers.js";
import { deriveFinalityRegistration } from "../src/capsules/finality-stake.js";
import {
  registrationChallenge,
  encodeVoteRegistration,
  verifyVoteRegistrationTransaction,
  voteRegistrationRevision,
} from "../src/capsules/vote-registration.js";

const seed = (name) =>
  sha256(Buffer.from("Qavvi SIMD-0772 public rehearsal only " + name));
const ed = (name) => bs58.encode(ed25519.getPublicKey(seed(name)));
const byte = (...values) => Uint8Array.of(...values);
const u32 = (n) => byte(n, n >>> 8, n >>> 16, n >>> 24);
const system = "11111111111111111111111111111111";
const vote = "Vote111111111111111111111111111111111111111";
function edSign(message, name, v2) {
  const sig = ed25519.sign(message, seed(name));
  return v2 ? concatBytes(byte(0), sig) : sig;
}

// No signing interface for user-supplied keys. A different finalization key
// and authority keep the two kinds of authorization independent in the demo.
export function registrationFixtures() {
  const voteAccount = ed("vote"),
    registration = deriveFinalityRegistration(voteAccount);
  const finalizer = ml_dsa44.keygen(seed("finalization"));
  const authority = ml_dsa44.keygen(seed("withdrawal"));
  const typed = deriveMlDsa44Address(authority.publicKey);
  const { message, context } = registrationChallenge(
    voteAccount,
    finalizer.publicKey,
  );
  const proof = ml_dsa44.sign(message, finalizer.secretKey, {
    context,
    extraEntropy: false,
  });
  const payload = encodeVoteRegistration(
    voteAccount,
    finalizer.publicKey,
    proof,
  );
  const blockhash = bs58.encode(seed("blockhash"));
  const computeUnitLimit = 200000,
    loadedAccountsDataSizeLimit = 1048576;
  const rows = [];
  for (const [v2, pq] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    for (const separate of [false, true]) {
      const withdrawer = pq ? typed.address : ed("withdrawal");
      const payer = separate ? ed("rent") : withdrawer;
      const keys = [
        payer,
        ...(separate ? [withdrawer] : []),
        registration,
        voteAccount,
        system,
        vote,
      ];
      const n = separate ? 2 : 1;
      const body = concatBytes(
        byte(v2 ? 130 : 129, n, n - 1, 3),
        u32(12),
        bs58.decode(blockhash),
        byte(1, keys.length),
        ...keys.map((key) => bs58.decode(key)),
        u32(computeUnitLimit),
        u32(loadedAccountsDataSizeLimit),
        byte(n + 3, 5, payload.length, payload.length >>> 8),
        byte(n + 1, n, n - 1, 0, n + 2),
        payload,
      );
      const signature = pq
        ? concatBytes(
            byte(1, typed.bump),
            authority.publicKey,
            ml_dsa44.sign(body, authority.secretKey, {
              context: bs58.decode(withdrawer),
              extraEntropy: false,
            }),
          )
        : edSign(body, "withdrawal", v2);
      const wire = concatBytes(
        body,
        separate ? edSign(body, "rent", v2) : byte(),
        signature,
      );
      const expected = {
        voteAccount,
        publicKey: finalizer.publicKey.slice(),
        withdrawer,
        payer,
        blockhash,
        computeUnitLimit,
        loadedAccountsDataSizeLimit,
      };
      rows.push({ wire, expected });
    }
  }
  finalizer.secretKey.fill(0);
  authority.secretKey.fill(0);
  return rows;
}

function run(args) {
  if (args.length === 1 && args[0] === "--demo") {
    const cases = registrationFixtures().map(({ wire, expected }) => {
      const report = verifyVoteRegistrationTransaction(wire, expected);
      return {
        format: report.format,
        withdrawer: report.withdrawerScheme,
        separatePayer: report.payer !== report.withdrawer,
        wireBytes: report.wireBytes,
        fits4096: report.fits4096,
        fits8192: report.fits8192,
        proofVerified: report.proofVerified,
        signaturesVerified: report.signaturesVerified,
      };
    });
    return {
      revision: voteRegistrationRevision,
      synthetic: true,
      executionVerified: false,
      cases,
    };
  }
  if (args.length === 3 && args[0] === "verify") {
    const expected = readVoteJson(args[2], 8192);
    const bytes = Buffer.from(expected.publicKey, "base64");
    if (
      bytes.length !== 1312 ||
      bytes.toString("base64") !== expected.publicKey
    )
      throw Error("Invalid expected public key.");
    return verifyVoteRegistrationTransaction(readPacket(args[1], 8192), {
      ...expected,
      publicKey: bytes,
    });
  }
  throw Error(
    "Usage: qavvi-vote-registration --demo | verify signed.bin policy.json",
  );
}

if (
  process.argv[1] &&
  process.argv[1] !== "-" &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    console.log(JSON.stringify(run(process.argv.slice(2)), null, 2));
  } catch {
    console.error(
      "Registration verification failed. Use --demo or verify signed.bin policy.json with independent policy inputs.",
    );
    process.exitCode = 1;
  }
}
