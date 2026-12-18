// One public, finalized snapshot. The caller must pin the vault program
// separately and supply that observation's slot (or a newer one).
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { shake256 } from "@noble/hashes/sha3.js";
import { mainnetGenesis, mainnetReadRpc } from "./devnet-rpc.js";
import {
  TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  checkTokenAccount,
} from "./token.js";
import { system, usdc, vaultAddresses, wsol } from "./vault-instructions.js";
import { fixtureId } from "./vault-preview.js";
import { copyBytes, equalBytes } from "./vector-v1.js";
import { address, fields } from "./wire.js";

const activeTag = new TextEncoder().encode("QAVVIV01");
const retiredTag = new TextEncoder().encode("QAVVIEND");
const size = 21872;

function check(ok, reason = "Invalid finalized vault accounts.") {
  if (!ok) throw Error(reason);
}

function account(row, owner, length) {
  check(
    row?.owner === owner &&
      row.executable === false &&
      Number.isSafeInteger(row.lamports) &&
      row.lamports > 0 &&
      row.space === length &&
      Array.isArray(row.data) &&
      row.data.length === 2 &&
      row.data[1] === "base64" &&
      typeof row.data[0] === "string" &&
      row.data[0].length === 4 * Math.ceil(length / 3),
  );
  let raw;
  try {
    raw = atob(row.data[0]);
  } catch {
    throw Error("Invalid vault account encoding.");
  }
  check(raw.length === length && btoa(raw) === row.data[0]);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function inspectState(row, programId, publicKey) {
  if (row === null)
    return { status: "absent", nonce: null, vaultLamports: "0" };
  const retired = row?.space === 16;
  const bytes = account(row, programId, retired ? 16 : size);
  const view = new DataView(bytes.buffer);
  const nonce = view.getBigUint64(8, true);
  const vaultLamports = String(row.lamports);
  if (retired) {
    check(
      equalBytes(bytes.subarray(0, 8), retiredTag) && nonce > 0n,
      "Invalid vault tombstone.",
    );
    return { status: "retired", nonce: String(nonce), vaultLamports };
  }
  check(
    equalBytes(bytes.subarray(0, 8), activeTag) &&
      nonce < 0xffff_ffff_ffff_ffffn &&
      equalBytes(bytes.subarray(16, 1328), publicKey),
    "Invalid vault identity or nonce.",
  );

  // solana-ml-dsa 0.1.0 stores 5,120 canonical u32 coefficients followed
  // by tr = SHAKE256(pk, 64). The verified program prepares the rows.
  const cacheEnd = size - 64;
  check(
    equalBytes(bytes.subarray(cacheEnd), shake256(publicKey, { dkLen: 64 })),
    "Vault prepared key mismatch.",
  );
  let populated = false;
  for (let i = 1328; i < cacheEnd; i += 4) {
    const coefficient = view.getUint32(i, true);
    check(coefficient < 8380417, "Malformed prepared vault key.");
    if (coefficient !== 0) populated = true;
  }
  check(populated, "Missing prepared vault key.");
  return { status: "ready", nonce: String(nonce), vaultLamports };
}

function tokenBalance(row, owner, mint) {
  if (row === null) return null;
  const data = account(row, TOKEN_PROGRAM_ID, 165);
  const balance = checkTokenAccount(
    { owner: row.owner, data },
    { owner, mint },
  );
  if (mint === wsol) {
    const reserve = new DataView(data.buffer).getBigUint64(113, true);
    check(
      BigInt(row.lamports) === reserve + balance,
      "Wrapped SOL account requires synchronization.",
    );
  }
  return String(balance);
}

export async function inspectVaultAccounts(input) {
  const {
    programId,
    publicKey,
    feePayer,
    minContextSlot,
    fetch: fetcher = globalThis.fetch,
  } = fields(input, [
    "programId",
    "publicKey",
    "feePayer",
    "minContextSlot",
    ...(Object.hasOwn(input, "fetch") ? ["fetch"] : []),
  ]);
  check(
    address(programId) !== fixtureId &&
      Number.isSafeInteger(minContextSlot) &&
      minContextSlot > 0,
  );
  const payerPoint = ed25519.Point.fromBytes(
    bs58.decode(address(feePayer)),
    false,
  );
  check(!payerPoint.isSmallOrder() && payerPoint.isTorsionFree());
  const key = copyBytes(publicKey, 1312);
  const { vault, source, destination } = vaultAddresses(programId, key);
  const keys = [
    feePayer,
    vault,
    source,
    destination,
    associatedTokenAddress(feePayer, wsol),
    associatedTokenAddress(feePayer, usdc),
  ];
  check(new Set(keys).size === keys.length && !keys.includes(programId));
  check(
    (await mainnetReadRpc(fetcher, "getGenesisHash", [])) === mainnetGenesis,
    "Solana mainnet required.",
  );
  const snapshot = await mainnetReadRpc(fetcher, "getMultipleAccounts", [
    keys,
    { encoding: "base64", commitment: "finalized", minContextSlot },
  ]);
  const slot = snapshot?.context?.slot;
  const rows = snapshot?.value;
  check(
    Number.isSafeInteger(slot) &&
      slot >= minContextSlot &&
      Array.isArray(rows) &&
      rows.length === keys.length,
  );
  account(rows[0], system, 0);
  return Object.freeze({
    slot,
    ...inspectState(rows[1], programId, key),
    payerLamports: String(rows[0].lamports),
    source: tokenBalance(rows[2], vault, wsol),
    destination: tokenBalance(rows[3], vault, usdc),
    payerWsol: tokenBalance(rows[4], feePayer, wsol),
    payerUsdc: tokenBalance(rows[5], feePayer, usdc),
  });
}
