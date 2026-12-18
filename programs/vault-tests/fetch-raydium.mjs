// Fetch only the fixed Raydium CPMM executable into the disposable SBF output
// directory. Never accept different program bytes silently after an upgrade.
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mainnetReadRpc, mainnetGenesis } from "../../src/capsules/devnet-rpc.js";

const root = process.env.SBF_OUT_DIR;
if (!root || process.argv.length !== 2) throw Error("Set SBF_OUT_DIR.");
if ((await mainnetReadRpc(fetch, "getGenesisHash", [])) !== mainnetGenesis)
  throw Error("Solana mainnet is required.");

const { value } = await mainnetReadRpc(fetch, "getAccountInfo", [
  "DMawCQzbgNTmbzaESc7o6pvL1KAeetY8zA7jNpzntHhU",
  { encoding: "base64", commitment: "finalized" },
]);
const data = Buffer.from(value.data[0], "base64");
const elf = data.subarray(45);
if (
  value.owner !== "BPFLoaderUpgradeab1e11111111111111111111111" ||
  data.readUInt32LE() !== 3 ||
  data.readBigUInt64LE(4) !== 463522946n ||
  createHash("sha256").update(elf).digest("hex") !==
    "c383e1c5b1f578f3d1bf42f12360fca67225b9adda0f3b6c293ad0d6b966818d"
) throw Error("Raydium program changed. Recheck the reference snapshot.");
await writeFile(join(root, "raydium_cpmm.so"), elf, { flag: "wx" });
