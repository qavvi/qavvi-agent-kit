// Builders for the single-pair, one-signer pilot. Inputs are local approvals.
// No RPC, key storage, funding or signing happens in this module.
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, bytesToHex } from "@noble/hashes/utils.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { address, fields, amount, pda } from "./wire.js";
import { mainnetGenesis } from "./devnet-rpc.js";
import { vaultPlan } from "./vault-preview.js";
import {
  TOKEN_PROGRAM_ID as token,
  associatedTokenAddress as ata,
} from "./token.js";
import {
  copyBytes,
  packSingleProgramV1,
  packProgramSequenceV1,
} from "./vector-v1.js";

export const pilotProgram = "DZe5ANXBu7nsma8pa6HJjToKsGoMYVdmtkqJq4dXdHar";
export const wsol = "So11111111111111111111111111111111111111112";
export const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const system = "11111111111111111111111111111111";
export const associated = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const domain = new TextEncoder().encode("qavvi-vault-v1");
const check = (ok, msg = "Invalid vault approval.") => {
  if (!ok) throw Error(msg);
};
const meta = (address, writable = false, signer = false) => ({
  address,
  writable,
  signer,
});
export function vaultAddresses(programId, publicKey) {
  const vault = pda(
    [domain, sha256(copyBytes(publicKey, 1312))],
    address(programId),
  );
  return { vault, source: ata(vault, wsol), destination: ata(vault, usdc) };
}

export function registrationMessage({
  programId,
  publicKey,
  feePayer,
  recentBlockhash,
}) {
  const { vault, source, destination } = vaultAddresses(programId, publicKey);
  check(feePayer !== vault && feePayer !== programId);
  const init = {
    program: programId,
    keys: [meta(feePayer, true, true), meta(vault, true), meta(system)],
    data: concatBytes(Uint8Array.of(0), publicKey),
  };
  const grow = {
    program: programId,
    keys: [meta(vault, true)],
    data: Uint8Array.of(3),
  };
  const create = (account, mint) => ({
    program: associated,
    keys: [
      meta(feePayer, true, true),
      meta(account, true),
      meta(vault),
      meta(mint),
      meta(system),
      meta(token),
    ],
    data: Uint8Array.of(1),
  });
  return packProgramSequenceV1(
    feePayer,
    recentBlockhash,
    [init, grow, grow, create(source, wsol), create(destination, usdc)],
    1400000,
  );
}

// All actions bind the same domain and nonce. A withdrawal may return only to
// the designated payer's canonical ATA. Only that payer can collect exit rent.
export function actionPlan(expected) {
  const action = expected.action;
  const shape = [
    "action",
    "programId",
    "publicKey",
    "nonce",
    "slot",
    "validUntilSlot",
    "feePayer",
  ];
  if (action === "swap") shape.push("amountIn", "minimumAmountOut");
  else if (action === "withdraw") shape.push("mint", "amountOut");
  else check(action === "exit");
  const terms = fields(expected, shape);
  const { publicKey, programId, slot, validUntilSlot, feePayer, nonce } = terms;
  const { vault, source, destination } = vaultAddresses(programId, publicKey);
  const payer = ed25519.Point.fromHex(bs58.decode(address(feePayer)));
  check(
    payer.isTorsionFree() &&
      !payer.isSmallOrder() &&
      feePayer !== programId &&
      feePayer !== vault,
  );
  if (action === "swap") {
    const plan = vaultPlan(terms);
    check(!plan.accounts.includes(feePayer));
    return { ...plan, writable: [0, 3, 4, 5, 6, 7, 11], units: 600000 };
  }
  const n = nonce === "0" ? 0n : amount(nonce);
  check(
    n < 0xffffffffffffffffn &&
      Number.isSafeInteger(slot) &&
      slot > 0 &&
      Number.isSafeInteger(validUntilSlot) &&
      validUntilSlot >= slot &&
      validUntilSlot - slot <= 150,
  );
  const header = new Uint8Array(33);
  const view = new DataView(header.buffer);
  view.setBigUint64(1, n, true);
  view.setBigUint64(9, BigInt(validUntilSlot), true);
  let accounts, writable;
  if (action === "withdraw") {
    check([wsol, usdc].includes(terms.mint));
    header[0] = 2;
    view.setBigUint64(17, amount(terms.amountOut), true);
    accounts = [
      vault,
      ata(vault, terms.mint),
      ata(feePayer, terms.mint),
      token,
      terms.mint,
    ];
    writable = [0, 1, 2];
  } else {
    header[0] = 4;
    accounts = [vault, source, destination, feePayer, token];
    writable = [0, 1, 2, 3];
  }
  check(
    new Set(accounts).size === accounts.length && !accounts.includes(programId),
  );
  const digest = sha256(
    concatBytes(
      domain,
      bs58.decode(mainnetGenesis),
      bs58.decode(programId),
      header,
      ...accounts.map((a) => bs58.decode(a)),
    ),
  );
  return {
    program: programId,
    accounts,
    header,
    digest,
    writable,
    units: 600000,
  };
}

export function buildVaultMessage(expected, signature, recentBlockhash) {
  const plan = actionPlan(expected);
  const sig = copyBytes(signature, 2420);
  check(
    ml_dsa44.verify(sig, plan.digest, copyBytes(expected.publicKey, 1312)),
    "ML-DSA-44 authority mismatch.",
  );
  const keys = plan.accounts.map((k, i) =>
    meta(
      k,
      plan.writable.includes(i),
      expected.action === "exit" && k === expected.feePayer,
    ),
  );
  const data = concatBytes(plan.header, sig);
  return {
    message: packSingleProgramV1(
      plan.program,
      expected.feePayer,
      recentBlockhash,
      [{ keys, data }],
      plan.units,
    ),
    digest: bytesToHex(plan.digest),
  };
}
