// Unsigned, fixed Solana v1 funding message. The caller must verify ownership
// of a newly generated key and the finalized vault before requesting funding.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import bs58 from "bs58";
import { address, fields } from "./wire.js";
import { copyBytes } from "./vector-v1.js";
import {
  TOKEN_PROGRAM_ID as token,
  associatedTokenAddress as ata,
} from "./token.js";
import {
  associated,
  pilotProgram,
  system,
  usdc,
  vaultAddresses,
  wsol,
} from "./vault-instructions.js";

const fixtureKeyHash =
  "ed9344712c66df7b5754333785c9a845abc5affdbfbdc8f3402fb2c02b03d798";

function check(ok) {
  if (!ok) throw Error("Invalid vault funding request.");
}

function checkPublicKey(publicKey) {
  check(bytesToHex(sha256(publicKey)) !== fixtureKeyHash);
  check(publicKey.subarray(0, 32).some((b) => b !== publicKey[0]));
  // Match the on-chain guard for each of the four packed t1 rows.
  for (let row = 32; row < publicKey.length; row += 320) {
    let valid = false;
    for (let i = row; i < row + 320; i += 5) {
      const coefficient = (publicKey[i] | (publicKey[i + 1] << 8)) & 1023;
      if (coefficient >= 32 && coefficient <= 991) {
        valid = true;
        break;
      }
    }
    check(valid);
  }
}

export function buildFundingMessage(options) {
  const { programId, publicKey, feePayer, recentBlockhash, amountIn } = fields(
    options,
    ["programId", "publicKey", "feePayer", "recentBlockhash", "amountIn"],
  );
  check(programId === pilotProgram && amountIn === "500000");
  const key = copyBytes(publicKey, 1312);
  checkPublicKey(key);
  const payer = ed25519.Point.fromBytes(bs58.decode(address(feePayer)), false);
  check(!payer.isSmallOrder() && payer.isTorsionFree());
  const lifetime = bs58.decode(address(recentBlockhash));
  // Registration creates both vault ATAs atomically. Funding only creates
  // the payer's return accounts and wraps SOL in the existing vault ATA.
  const { source } = vaultAddresses(programId, key);
  const payerWsol = ata(feePayer, wsol);
  const payerUsdc = ata(feePayer, usdc);

  const writable = [feePayer, source, payerWsol, payerUsdc];
  const readonly = [wsol, usdc, system, token, associated];
  const keys = [...writable, ...readonly];
  check(new Set(keys).size === keys.length && !keys.includes(programId));
  const create = (target, mint) => ({
    program: associated,
    accounts: [feePayer, target, feePayer, mint, system, token],
    data: Uint8Array.of(1), // CreateIdempotent
  });
  const transfer = new Uint8Array(12);
  const view = new DataView(transfer.buffer);
  view.setUint32(0, 2, true); // System Transfer
  view.setBigUint64(4, BigInt(amountIn), true);
  const ixs = [
    create(payerWsol, wsol),
    create(payerUsdc, usdc),
    { program: system, accounts: [feePayer, source], data: transfer },
    { program: token, accounts: [source], data: Uint8Array.of(17) }, // SyncNative
  ];

  // SIMD-0385. One signer, no priority fee, no lookup tables. All instruction
  // headers precede the account lists and data. No caller-defined metas.
  const config = new Uint8Array(8);
  const limits = new DataView(config.buffer);
  limits.setUint32(0, 400_000, true);
  limits.setUint32(4, 64 * 1024 * 1024, true);
  const index = (account) => {
    const i = keys.indexOf(account);
    check(i >= 0);
    return i;
  };
  const message = concatBytes(
    Uint8Array.of(0x81, 1, 0, readonly.length, 12, 0, 0, 0),
    lifetime,
    Uint8Array.of(ixs.length, keys.length),
    ...keys.map((k) => bs58.decode(k)),
    config,
    ...ixs.map(({ program, accounts, data }) =>
      Uint8Array.of(index(program), accounts.length, data.length, 0),
    ),
    ...ixs.map(({ accounts, data }) =>
      concatBytes(Uint8Array.from(accounts, index), data),
    ),
  );
  check(message.length + 64 <= 4096);
  return message;
}
