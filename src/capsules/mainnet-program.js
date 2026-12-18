// Inventory only. An executable flag, ELF header or hash from RPC is never a
// trusted release pin. This module has no account-creation or transaction path.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { mainnetGenesis, mainnetReadRpc } from "./devnet-rpc.js";
import { vectorProgram } from "./vector-v1.js";
import { pda } from "./wire.js";

const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
// Agave feature_set::enable_tx_v1 (SIMD-0385).
const txV1 = "txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL";
const featureOwner = "Feature111111111111111111111111111111111111";
const targets = [
  ["devnet-vector", vectorProgram],
  ["published-vector", "vectorcLBXJ2TuoKuUygkEi6FWqvBnbHDEDWoYamfjV"],
  ["ml-dsa-44-verifier", "MLDSA44TaUaTDm3hyxNPM5JTq4ZnjVLeRKicWeXuWzA"],
].map(([role, address]) => ({
  role,
  address,
  programData: pda([bs58.decode(address)], loader),
}));

function check(ok) {
  if (!ok) throw Error("Invalid Solana program snapshot.");
}

function accountBytes(account) {
  const { data, space, executable, owner } = account;
  check(
    typeof executable === "boolean" &&
      typeof owner === "string" &&
      owner.length <= 44 &&
      bs58.decodeUnsafe(owner)?.length === 32 &&
      Number.isSafeInteger(space) &&
      space >= 0 &&
      Array.isArray(data) &&
      data.length === 2 &&
      data[1] === "base64" &&
      typeof data[0] === "string" &&
      data[0].length === Math.ceil(space / 3) * 4,
  );
  let binary;
  try {
    binary = atob(data[0]);
  } catch {
    throw Error("Invalid Solana program snapshot.");
  }
  check(binary.length === space && btoa(binary) === data[0]);
  const bytes = new Uint8Array(space);
  for (let i = 0; i < space; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function inspectFormat(account, slot) {
  const inactive = { address: txV1, active: false, activationSlot: null };
  if (account === null) return inactive;
  check(account.owner === featureOwner && account.executable === false);
  const data = accountBytes(account);
  check(data.length === 9 && data[0] <= 1);
  if (data[0] === 0) return inactive;
  const activationSlot = Number(
    new DataView(data.buffer).getBigUint64(1, true),
  );
  check(Number.isSafeInteger(activationSlot) && activationSlot <= slot);
  return { address: txV1, active: true, activationSlot };
}

function inspect(target, account, release, slot) {
  const { address, role, programData } = target;
  if (account === null) return { address, role, status: "missing" };
  const program = accountBytes(account);
  if (!account.executable) return { address, role, status: "not-executable" };
  if (account.owner !== loader)
    return { address, role, status: "unsupported-loader" };

  // Loader v3 Program and ProgramData are separate accounts. Check the
  // canonical PDA and the pointer before interpreting any deployment bytes.
  check(
    program.length === 36 &&
      new DataView(program.buffer).getUint32(0, true) === 2 &&
      bs58.encode(program.subarray(4)) === programData &&
      release?.owner === loader &&
      release.executable === false,
  );
  const bytes = accountBytes(release);
  const view = new DataView(bytes.buffer);
  check(
    bytes.length > 45 &&
      view.getUint32(0, true) === 3 &&
      (bytes[12] === 0 || bytes[12] === 1),
  );
  const deploymentSlot = Number(view.getBigUint64(4, true));
  check(deploymentSlot > 0 && deploymentSlot <= slot);
  // Hash the entire allocation after loader metadata, including any padding.
  const code = bytes.subarray(45);
  return {
    address,
    role,
    status: "unverified",
    programData,
    deploymentSlot,
    upgradeAuthority: bytes[12] ? bs58.encode(bytes.subarray(13, 45)) : null,
    codeBytes: code.length,
    codeSha256: bytesToHex(sha256(code)),
  };
}

export async function inspectMainnetProgram({ fetch = globalThis.fetch } = {}) {
  const genesisHash = await mainnetReadRpc(fetch, "getGenesisHash", []);
  if (genesisHash !== mainnetGenesis) throw Error("Solana mainnet required.");

  // One finalized bank for all pointers and bytecode, including during upgrades.
  const keys = targets
    .map((t) => t.address)
    .concat(
      targets.map((t) => t.programData),
      txV1,
    );
  const snapshot = await mainnetReadRpc(fetch, "getMultipleAccounts", [
    keys,
    { encoding: "base64", commitment: "finalized" },
  ]);
  const slot = snapshot?.context?.slot;
  const accounts = snapshot?.value;
  check(
    Number.isSafeInteger(slot) &&
      slot > 0 &&
      Array.isArray(accounts) &&
      accounts.length === keys.length,
  );
  return {
    network: "mainnet-beta",
    genesisHash,
    slot,
    verified: false,
    transactionV1: inspectFormat(accounts.at(-1), slot),
    programs: targets.map((target, i) =>
      inspect(target, accounts[i], accounts[i + targets.length], slot),
    ),
  };
}
