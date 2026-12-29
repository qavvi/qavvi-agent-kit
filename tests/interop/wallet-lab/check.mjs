import { open } from "node:fs/promises";
import * as kit from "@solana/kit";
import * as web3 from "@solana/web3.js";
import { verifyWalletCompatibility } from "../../../src/capsules/wallet-lab.js";

async function readWire(file) {
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 8192) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw Error();
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}
const args = process.argv.slice(2);
if (args.length !== 1 || args[0] === "--help") {
  console.error("Usage: node check.mjs <signed-v2.bin>");
  if (args[0] !== "--help") process.exitCode = 2;
} else {
  const wire = await readWire(args[0]).catch(() => null);
  if (!wire) {
    console.error("Expected a local file containing 1 to 8192 bytes.");
    process.exitCode = 2;
  } else {
    try {
      const result = await verifyWalletCompatibility(wire, { kit, web3 });
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      const stage = error.message.startsWith("Solana Kit")
        ? "Kit"
        : error.message.startsWith("Solana web3.js")
          ? "web3.js"
          : "Capsules";
      console.error("Wallet compatibility check failed in " + stage + ".");
      process.exitCode = 1;
    }
  }
}
