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
  verifyVoteUnregistrationTransaction,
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
function typedSign(message, key, typed) {
  return concatBytes(
    byte(1, typed.bump),
    key.publicKey,
    ml_dsa44.sign(message, key.secretKey, {
      context: bs58.decode(typed.address),
      extraEntropy: false,
    }),
  );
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
        ? typedSign(body, authority, typed)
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

// Standalone instruction 22. Payer and withdrawer are always first.
// If a signer also receives the refund, its privileges merge to writable.
export function unregistrationFixtures() {
  const voteAccount = ed("vote");
  const registration = deriveFinalityRegistration(voteAccount);
  const blockhash = bs58.encode(seed("blockhash"));
  const computeUnitLimit = 200000,
    loadedAccountsDataSizeLimit = 1048576;
  const authority = ml_dsa44.keygen(seed("withdrawal"));
  const sponsor = ml_dsa44.keygen(seed("rent"));
  const typed = deriveMlDsa44Address(authority.publicKey);
  const fee = deriveMlDsa44Address(sponsor.publicKey);
  const rows = [];
  for (const [v2, pq, separate, refund] of [
    [false, false, false, "withdrawer"],
    [false, false, true, "withdrawer"],
    [false, false, true, "payer"],
    [true, false, true, "other"],
    [true, true, false, "withdrawer"],
    [true, true, true, "other"],
  ]) {
    const withdrawer = pq ? typed.address : ed("withdrawal");
    const payer = !separate ? withdrawer : pq ? fee.address : ed("rent");
    const recipient = { withdrawer, payer, other: ed("recipient") }[refund];
    const keys = [
      payer,
      ...(separate ? [withdrawer] : []),
      registration,
      ...(refund === "other" ? [recipient] : []),
      voteAccount,
      vote,
    ];
    const accounts = [voteAccount, registration, withdrawer, recipient];
    const readonlySigned = separate && recipient !== withdrawer ? 1 : 0;
    const body = concatBytes(
      byte(v2 ? 130 : 129, separate ? 2 : 1, readonlySigned, 2),
      u32(12),
      bs58.decode(blockhash),
      byte(1, keys.length),
      ...keys.map((key) => bs58.decode(key)),
      u32(computeUnitLimit),
      u32(loadedAccountsDataSizeLimit),
      byte(keys.indexOf(vote), 4, 4, 0),
      byte(...accounts.map((key) => keys.indexOf(key))),
      u32(22),
    );
    const signatures = [];
    if (separate)
      signatures.push(
        pq ? typedSign(body, sponsor, fee) : edSign(body, "rent", v2),
      );
    signatures.push(
      pq ? typedSign(body, authority, typed) : edSign(body, "withdrawal", v2),
    );
    rows.push({
      wire: concatBytes(body, ...signatures),
      expected: {
        voteAccount,
        withdrawer,
        payer,
        recipient,
        blockhash,
        computeUnitLimit,
        loadedAccountsDataSizeLimit,
      },
    });
  }
  authority.secretKey.fill(0);
  sponsor.secretKey.fill(0);
  return rows;
}

function run(args) {
  if (args.length === 1 && args[0] === "--demo-unregister") {
    return {
      revision: voteRegistrationRevision,
      synthetic: true,
      executionVerified: false,
      cases: unregistrationFixtures().map(({ wire, expected }) =>
        verifyVoteUnregistrationTransaction(wire, expected),
      ),
    };
  }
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
  if (args.length === 3 && args[0] === "verify-unregister") {
    return verifyVoteUnregistrationTransaction(
      readPacket(args[1], 8192),
      readVoteJson(args[2], 8192),
    );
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
    "Usage: qavvi-vote-registration --demo | --demo-unregister | verify signed.bin policy.json | verify-unregister signed.bin policy.json",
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
      "Vote verification failed. Use --demo or --demo-unregister. For signed.bin and policy.json, use verify or verify-unregister with independent policy inputs.",
    );
    process.exitCode = 1;
  }
}
