// Registration and admission checks pinned to the merged proposal.
// No feature activation, account authentication or validator selection.
import bs58 from "bs58";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { address, fields } from "./wire.js";
import { copyBytes, equalBytes } from "./vector-v1.js";
import {
  deriveFinalityRegistration,
  parseFinalityRegistration,
} from "./finality-stake.js";
import { inspectRegistrationWire } from "./readiness-inspect.js";

export const voteRegistrationRevision =
  "22a89cbdb526db9f08ec05e5cc3f813ade5e5568";
const voteProgram = "Vote111111111111111111111111111111111111111";
const system = "11111111111111111111111111111111";
const context = new TextEncoder().encode("ALPENGLOW_PQ_POP");
function check(ok, why) {
  if (!ok) throw Error(why);
}

export function registrationChallenge(voteAccount, publicKey) {
  return {
    message: concatBytes(
      bs58.decode(address(voteAccount)),
      copyBytes(publicKey, 1312),
    ),
    context: context.slice(),
  };
}

export function encodeVoteRegistration(voteAccount, publicKey, proof) {
  const data = concatBytes(
    Uint8Array.of(21, 0, 0, 0),
    copyBytes(publicKey, 1312),
    copyBytes(proof, 2420),
  );
  verifyVoteRegistration(voteAccount, data);
  return data;
}

// Qavvi's strict client profile rejects trailing data even where a Vote
// Program decoder could ignore it. Never infer possession from a PQF1 PDA.
export function verifyVoteRegistration(voteAccount, data) {
  const instruction = copyBytes(data, 3736);
  check(
    new DataView(instruction.buffer).getUint32(0, true) === 21,
    "Expected registration instruction 21.",
  );
  const publicKey = instruction.slice(4, 1316);
  const { message, context } = registrationChallenge(voteAccount, publicKey);
  check(
    ml_dsa44.verify(instruction.subarray(1316), message, publicKey, {
      context,
    }),
    "Invalid ML-DSA-44 proof of possession.",
  );
  return {
    voteAccount,
    publicKey,
    registration: deriveFinalityRegistration(voteAccount),
    proofVerified: true,
  };
}

// The caller chooses the operation. Never infer it, the authority, or the
// destination of the registration balance from an untrusted transaction.
function inspectVoteIntent(wire, expected, operation) {
  const removing = operation === "unregister";
  const e = fields(expected, [
    "voteAccount",
    removing ? "recipient" : "publicKey",
    "withdrawer",
    "payer",
    "blockhash",
    "computeUnitLimit",
    "loadedAccountsDataSizeLimit",
  ]);
  const vote = address(e.voteAccount),
    pda = deriveFinalityRegistration(vote);
  const payer = address(e.payer),
    withdrawer = address(e.withdrawer);
  const recipient = removing ? address(e.recipient) : null;
  const separate = withdrawer !== payer;
  // Refunds may go to either signer. No signer or refund destination
  // may alias the vote account, registration PDA, or invoked program.
  const keys = [
    ...new Set(removing ? [payer, withdrawer, recipient] : [payer, withdrawer]),
    pda,
    vote,
    ...(removing ? [] : [system]),
    voteProgram,
  ];
  const writable = new Set(removing ? [payer, pda, recipient] : [payer, pda]);
  check(
    new Set(keys).size === keys.length,
    "Aliased vote registration accounts.",
  );
  const info = inspectRegistrationWire(wire);
  check(
    (info.version === 1 || info.version === 2) &&
      info.lifetime === address(e.blockhash) &&
      info.config.mask === 12 &&
      info.config.computeUnitLimit === e.computeUnitLimit &&
      info.config.loadedAccountsDataSizeLimit ===
        e.loadedAccountsDataSizeLimit &&
      e.computeUnitLimit > 0 &&
      e.computeUnitLimit <= 1400000 &&
      e.loadedAccountsDataSizeLimit > 0 &&
      e.loadedAccountsDataSizeLimit <= 67108864,
    "Unexpected registration format, blockhash or resource limits.",
  );
  check(
    info.signers.length === (separate ? 2 : 1) &&
      info.feePayer === payer &&
      info.signers.at(-1).address === withdrawer &&
      (removing || !separate || info.feePayerScheme === "Ed25519") &&
      info.accountKeys.length === keys.length &&
      keys.every((key) => info.accountKeys.includes(key)) &&
      info.writableAccountIndices.length === writable.size &&
      info.writableAccountIndices.every((i) =>
        writable.has(info.accountKeys[i]),
      ),
    "Invalid registration roles or account privileges.",
  );
  const [ix] = info.instructions;
  const accounts = removing
    ? [vote, pda, withdrawer, recipient]
    : [vote, pda, withdrawer, payer, system];
  check(
    info.instructionCount === 1 &&
      ix.programId === voteProgram &&
      ix.dataBytes === (removing ? 4 : 3736) &&
      ix.accountIndices.length === accounts.length &&
      ix.accountIndices.every((i, j) => info.accountKeys[i] === accounts[j]),
    "Unexpected Vote Program instruction or account order.",
  );
  const data = Uint8Array.from(atob(ix.dataBase64), (c) => c.charCodeAt(0));
  const report = {
    revision: voteRegistrationRevision,
    voteAccount: vote,
    registration: pda,
    withdrawer,
    payer,
    format: info.format,
    withdrawerScheme: info.signers.at(-1).scheme,
    messageBytes: info.messageBytes,
    wireBytes: info.wireBytes,
    fits4096: info.wireBytes <= 4096,
    fits8192: info.wireBytes <= 8192,
    signaturesVerified: true,
    executionVerified: false,
  };
  return { report, data, e, payerScheme: info.feePayerScheme };
}

export function verifyVoteRegistrationTransaction(wire, expected) {
  const { report, data, e } = inspectVoteIntent(wire, expected, "register");
  const result = verifyVoteRegistration(report.voteAccount, data);
  check(
    equalBytes(result.publicKey, copyBytes(e.publicKey, 1312)),
    "Unexpected finalization key.",
  );
  return Object.freeze({ ...report, proofVerified: true });
}

// SIMD-0772 instruction 22 is a four-byte discriminant with no public key
// or proof of possession. The signed request cannot establish PDA state.
export function verifyVoteUnregistrationTransaction(wire, expected) {
  const { report, data, e, payerScheme } = inspectVoteIntent(
    wire,
    expected,
    "unregister",
  );
  check(
    new DataView(data.buffer).getUint32(0, true) === 22,
    "Expected unregistration instruction 22.",
  );
  return Object.freeze({
    ...report,
    operation: "unregister",
    recipient: e.recipient,
    payerScheme,
    currentAuthorityVerified: false,
    refundVerified: false,
  });
}

// Input is the complete set AFTER other eligibility checks, BEFORE ranking.
// Invalid program records are excluded. Missing or repeated rows cannot be
// safely interpreted as different validators in this caller-supplied set.
export function filterUniqueVoteKeys(candidates) {
  check(
    Array.isArray(candidates) && candidates.length <= 65536,
    "Expected up to 65536 candidate records.",
  );
  const seen = new Set(),
    counts = new Map(),
    rows = [];
  for (let i = 0; i < candidates.length; i++) {
    const row = fields(Object.getOwnPropertyDescriptor(candidates, i)?.value, [
      "voteAccount",
      "address",
      "owner",
      "data",
    ]);
    const voteAccount = address(row.voteAccount);
    check(!seen.has(voteAccount), "Duplicate vote account.");
    seen.add(voteAccount);
    let key = null;
    try {
      key = bytesToHex(parseFinalityRegistration(row));
    } catch {
      /* Missing or invalid registration is ineligible. */
    }
    if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
    rows.push({ voteAccount, key });
  }
  const eligible = [],
    excluded = [];
  for (const { voteAccount, key } of rows) {
    if (key !== null && counts.get(key) === 1) eligible.push(voteAccount);
    else
      excluded.push({
        voteAccount,
        reason: key === null ? "invalid-registration" : "shared-key",
      });
  }
  return { eligible, excluded };
}
