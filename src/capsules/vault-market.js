// Match the deployed Raydium CPMM release used in the Mollusk pool replay.
// The approved digest covers the entire ProgramData payload, including slack.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { mainnetGenesis, mainnetReadRpc } from "./devnet-rpc.js";
import { fields, pda } from "./wire.js";

const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const programId = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const programData = "DMawCQzbgNTmbzaESc7o6pvL1KAeetY8zA7jNpzntHhU";
const deploymentSlot = 463522946;
const codeSha256 =
  "c383e1c5b1f578f3d1bf42f12360fca67225b9adda0f3b6c293ad0d6b966818d";
const upgradeAuthority = "FytDrVzDybM1TwFQPGb8qaxZR7dBCzNeqT3vtQsceZQK";

function check(ok) {
  if (!ok)
    throw Error("Raydium CPMM deployment does not match the reviewed release.");
}

function read(row, executable, size) {
  check(
    row?.owner === loader &&
      row.executable === executable &&
      row.space === size &&
      Array.isArray(row.data) &&
      row.data.length === 2 &&
      row.data[1] === "base64" &&
      typeof row.data[0] === "string" &&
      row.data[0].length === Math.ceil(size / 3) * 4,
  );
  let raw;
  try {
    raw = atob(row.data[0]);
  } catch {
    throw Error("Invalid Raydium account encoding.");
  }
  check(raw.length === size && btoa(raw) === row.data[0]);
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export async function inspectVaultMarket(input) {
  const { minContextSlot, fetch: fetcher = globalThis.fetch } = fields(input, [
    "minContextSlot",
    ...(Object.hasOwn(input, "fetch") ? ["fetch"] : []),
  ]);
  check(Number.isSafeInteger(minContextSlot) && minContextSlot > 0);
  check(pda([bs58.decode(programId)], loader) === programData);
  check(
    (await mainnetReadRpc(fetcher, "getGenesisHash", [])) === mainnetGenesis,
  );
  const result = await mainnetReadRpc(fetcher, "getMultipleAccounts", [
    [programId, programData],
    { commitment: "finalized", encoding: "base64", minContextSlot },
  ]);
  const slot = result?.context?.slot;
  check(
    Number.isSafeInteger(slot) &&
      slot >= minContextSlot &&
      slot > deploymentSlot &&
      Array.isArray(result.value) &&
      result.value.length === 2,
  );
  const program = read(result.value[0], true, 36);
  check(
    new DataView(program.buffer).getUint32(0, true) === 2 &&
      bs58.encode(program.subarray(4)) === programData,
  );
  const data = read(result.value[1], false, 45 + 793824);
  const meta = new DataView(data.buffer);
  check(
    meta.getUint32(0, true) === 3 &&
      meta.getBigUint64(4, true) === BigInt(deploymentSlot) &&
      data[12] === 1 &&
      bs58.encode(data.subarray(13, 45)) === upgradeAuthority,
  );
  if (bytesToHex(sha256(data.subarray(45))) !== codeSha256)
    throw Error("Raydium CPMM bytecode hash mismatch.");
  return Object.freeze({
    slot,
    programId,
    deploymentSlot,
    codeSha256,
    upgradeAuthority,
  });
}
