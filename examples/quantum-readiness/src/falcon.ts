/**
 * Your Falcon-512 key, kept in a JSON file next to this project (git-ignored by `*-keypair.json`).
 *
 *   { "scheme": "falcon512", "publicKey": "<897 bytes, hex>", "secretKey": "<1,281 bytes, hex>" }
 *
 * The secret key IS the wallet: whoever has it can move everything in your Vector wallet. Devnet only.
 */
import { open, readFile } from "node:fs/promises";
import {
  falcon512Keygen,
  fromHex,
  toHex,
  vectorRefFor,
  type VectorKey,
  type VectorRef,
} from "@quantum-ready/vector-kit";
import type { Address } from "@solana/kit";

export type FalconKey = Extract<VectorKey, { scheme: "falcon512" }>;

interface FalconKeyFile {
  scheme: "falcon512";
  publicKey: string;
  secretKey: string;
}

/** Load the Falcon key at `path`, or null if there is no file. */
export async function loadFalconKey(path: string): Promise<FalconKey | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  const json = JSON.parse(text) as FalconKeyFile;
  if (json.scheme !== "falcon512")
    throw new Error(`${path} is not a Falcon-512 key file`);
  const keypair = {
    publicKey: fromHex(json.publicKey),
    secretKey: fromHex(json.secretKey),
  };
  if (keypair.publicKey.length !== 897)
    throw new Error(
      `${path}: a Falcon-512 public key is 897 bytes, got ${keypair.publicKey.length}`,
    );
  return { scheme: "falcon512", keypair };
}

/** Generate a Falcon-512 key and write it to `path` (mode 0600). Refuses to overwrite an existing file. */
export async function createFalconKey(path: string): Promise<FalconKey> {
  const keypair = falcon512Keygen();
  const body: FalconKeyFile = {
    scheme: "falcon512",
    publicKey: toHex(keypair.publicKey),
    secretKey: toHex(keypair.secretKey),
  };
  const file = await open(path, "wx", 0o600); // 'wx' fails with EEXIST rather than overwrite a key
  try {
    await file.writeFile(JSON.stringify(body, null, 2) + "\n");
  } finally {
    await file.close();
  }
  return { scheme: "falcon512", keypair };
}

/** The two addresses a Falcon key controls: its Vector account and that account's system PDA (the wallet). */
export function falconRef(
  key: FalconKey,
  programId: Address,
): Promise<VectorRef> {
  return vectorRefFor(key, programId);
}
