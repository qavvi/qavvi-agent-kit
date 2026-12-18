// Compare a finalized observation to an independently built release. No
// program ID, release hash or authority may be inferred from an RPC response.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { mainnetGenesis, mainnetReadRpc } from "./devnet-rpc.js";
import { fixtureId } from "./vault-preview.js";
import { address, fields, pda } from "./wire.js";

const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const featureOwner = "Feature111111111111111111111111111111111111";
// Agave enable_tx_v1 and enable_sbpf_v3_deployment_and_execution.
const txV1 = "txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL";
const sbfV3 = "5cC3foj77CWun58pC51ebHFUWavHWKarWyR5UUik7dnC";
const programSize = 36;
const dataHeader = 45;
const bufferHeader = 37;
// Bound the full base64 allocation inside the 4 MiB mainnet reader.
const maxCode = 2 * 1024 * 1024;

function check(ok, reason = "Invalid Qavvi vault deployment.") {
  if (!ok) throw Error(reason);
}

function options(input, required, optional = []) {
  const values = fields(input, [
    ...required,
    ...[...optional, "fetch"].filter((k) => Object.hasOwn(input, k)),
  ]);
  check(
    Number.isSafeInteger(values.codeBytes) &&
      values.codeBytes > 128 &&
      values.codeBytes <= maxCode,
    "Invalid vault executable size.",
  );
  return values;
}

async function network(fetcher) {
  const genesis = await mainnetReadRpc(fetcher, "getGenesisHash", []);
  check(genesis === mainnetGenesis, "Solana mainnet required.");
}

function decode(account, owner, executable, max) {
  check(account?.owner === owner && account.executable === executable);
  const { space, data } = account;
  check(
    Number.isSafeInteger(space) &&
      space > 0 &&
      space <= max &&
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
    throw Error("Malformed vault account data.");
  }
  check(binary.length === space && btoa(binary) === data[0]);
  const bytes = new Uint8Array(space);
  for (let i = 0; i < space; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function featureSlot(account, bankSlot) {
  const bytes = decode(account, featureOwner, false, 9);
  check(
    bytes.length === 9 && bytes[0] === 1,
    "Required Solana feature inactive.",
  );
  const slot = Number(new DataView(bytes.buffer).getBigUint64(1, true));
  check(slot > 0 && slot <= bankSlot, "Invalid feature activation slot.");
  return slot;
}

// The loader is responsible for validating the executable. Also reject a
// placeholder, non-v3 ELF, or a pin whose length cuts through a loaded segment.
function checkElf(code) {
  const v = new DataView(code.buffer, code.byteOffset, code.length);
  const headers = v.getUint16(56, true);
  check(
    v.getUint32(0) === 0x7f454c46 &&
      code[4] === 2 &&
      code[5] === 1 &&
      code[6] === 1 &&
      v.getUint16(18, true) === 247 &&
      v.getUint32(20, true) === 1 &&
      v.getBigUint64(32, true) === 64n &&
      v.getUint32(48, true) === 3 &&
      v.getUint16(52, true) === 64 &&
      v.getUint16(54, true) === 56 &&
      headers > 0 &&
      64 + 56 * headers <= code.length,
    "Expected an sBPF v3 vault ELF.",
  );
  let text = false;
  for (let i = 0; i < headers; i++) {
    const base = 64 + 56 * i;
    if (v.getUint32(base, true) !== 1) continue; // PT_LOAD
    const offset = v.getBigUint64(base + 8, true);
    const length = v.getBigUint64(base + 32, true);
    check(offset + length <= BigInt(code.length), "Truncated vault ELF.");
    if (v.getUint32(base + 4, true) === 1 && length > 8n) text = true; // PF_X
  }
  check(text, "Missing vault executable segment.");
}

export async function inspectVaultDeployment(input) {
  const {
    programId,
    codeSha256,
    codeBytes,
    upgradeAuthority,
    deploymentSlot,
    fetch: fetcher = globalThis.fetch,
  } = options(
    input,
    ["programId", "codeSha256", "codeBytes", "upgradeAuthority"],
    ["deploymentSlot"],
  );
  check(
    address(programId) !== fixtureId && programId !== loader,
    "Invalid pilot program ID.",
  );
  if (upgradeAuthority !== null) address(upgradeAuthority);
  check(
    typeof codeSha256 === "string" && /^[a-f0-9]{64}$/.test(codeSha256),
    "Expected a SHA-256 release pin.",
  );
  if (deploymentSlot !== undefined)
    check(Number.isSafeInteger(deploymentSlot) && deploymentSlot > 0);
  const programData = pda([bs58.decode(programId)], loader);
  await network(fetcher);
  const keys = [programId, programData, txV1, sbfV3];
  const snapshot = await mainnetReadRpc(fetcher, "getMultipleAccounts", [
    keys,
    { encoding: "base64", commitment: "finalized" },
  ]);
  const slot = snapshot?.context?.slot;
  const rows = snapshot?.value;
  check(
    Number.isSafeInteger(slot) &&
      slot > 0 &&
      Array.isArray(rows) &&
      rows.length === keys.length,
  );
  const transactionV1Slot = featureSlot(rows[2], slot);
  const sbfV3Slot = featureSlot(rows[3], slot);
  const program = decode(rows[0], loader, true, programSize);
  check(
    program.length === programSize &&
      new DataView(program.buffer).getUint32(0, true) === 2 &&
      bs58.encode(program.subarray(4)) === programData,
    "Invalid vault ProgramData pointer.",
  );
  const bytes = decode(rows[1], loader, false, dataHeader + maxCode);
  check(bytes.length >= dataHeader + codeBytes, "Truncated vault deployment.");
  const meta = new DataView(bytes.buffer);
  check(meta.getUint32(0, true) === 3 && bytes[12] <= 1);
  const deployed = Number(meta.getBigUint64(4, true));
  // Loader upgrades have a one-slot activation delay.
  check(
    deployed >= sbfV3Slot &&
      deployed < slot &&
      (deploymentSlot === undefined || deploymentSlot === deployed),
    "Unexpected or inactive vault deployment slot.",
  );
  // The loader can leave stale bytes in 13..45 after making a program
  // immutable. Only the Option tag establishes whether authority exists.
  const authority =
    bytes[12] === 1 ? bs58.encode(bytes.subarray(13, dataHeader)) : null;
  check(authority === upgradeAuthority, "Unexpected vault upgrade authority.");
  const code = bytes.subarray(dataHeader, dataHeader + codeBytes);
  check(
    bytes.subarray(dataHeader + codeBytes).every((x) => x === 0),
    "Unexpected bytes after the vault ELF.",
  );
  check(
    bytesToHex(sha256(code)) === codeSha256,
    "Vault release hash mismatch.",
  );
  checkElf(code);
  return Object.freeze({
    verified: true,
    network: "mainnet-beta",
    genesisHash: mainnetGenesis,
    slot,
    programId,
    programData,
    codeBytes,
    codeSha256,
    upgradeAuthority,
    deploymentSlot: deployed,
    allocatedCodeBytes: bytes.length - dataHeader,
    transactionV1Slot,
    sbfV3Slot,
  });
}

export async function estimateVaultRent(input) {
  const { codeBytes, fetch: fetcher = globalThis.fetch } = options(input, [
    "codeBytes",
  ]);
  await network(fetcher);
  const sizes = [
    programSize,
    dataHeader + codeBytes,
    bufferHeader + codeBytes,
    21872,
    165,
    16,
  ];
  const quotes = new Map();
  for (const size of sizes) {
    if (quotes.has(size)) continue;
    const value = await mainnetReadRpc(
      fetcher,
      "getMinimumBalanceForRentExemption",
      [size, { commitment: "finalized" }],
    );
    check(
      Number.isSafeInteger(value) && value > 0,
      "Invalid vault rent quote.",
    );
    quotes.set(size, BigInt(value));
  }
  const [program, data, buffer, vault, token, tombstone] = sizes.map((size) =>
    quotes.get(size),
  );
  const deployment = program + data;
  const setup = vault + 4n * token;
  // Loader-v3 drains the upload buffer back to the payer before ProgramData
  // creation. At exact allocation the buffer fits within the data reserve.
  check(buffer <= data, "Inconsistent deployment rent quote.");
  return Object.freeze({
    network: "mainnet-beta",
    genesisHash: mainnetGenesis,
    codeBytes,
    programLamports: String(program),
    programDataLamports: String(data),
    bufferLamports: String(buffer),
    vaultLamports: String(vault),
    tokenAccountLamports: String(token),
    tombstoneLamports: String(tombstone),
    deploymentLamports: String(deployment),
    setupLamports: String(setup),
    peakLamports: String(deployment + setup),
  });
}
