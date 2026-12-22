/**
 * Post-quantum keys in JSON files under AIRLOCK_DIR (mode 0600, git-ignored): Challenge 7's files,
 * one per scheme, plus the key a member migrates to.
 *
 *   falcon512  { "scheme": "falcon512", "publicKey": hex, "secretKey": hex }
 *   mldsa44    { "scheme": "mldsa44",   "publicKey": hex, "secretKey": hex }
 *   xmss       { "scheme": "xmss", "identity": hex, "secrets": hex, "parameter": hex, "nextLeaf": n }
 *
 * XMSS is stateful: each of its 256 leaves may sign once. The file records the next leaf BEFORE a
 * signature is made, so a crash can waste a leaf but never reuse one. (The Vector account also
 * records the lowest leaf it accepts; `buildVectorInstructions` skips ahead to it.) A signature
 * spends its leaf even if the transaction never lands, so nothing here signs a transaction before
 * its size has been checked.
 *
 * After a migration the old key's file is renamed to `<scheme>-key.retired-<time>.json`: that key can
 * no longer sign for the account, and the file must not be mistaken for a live one.
 *
 * The secret keys ARE the wallets. Unaudited libraries, devnet only.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import {
  falcon512Keygen,
  fromHex,
  mldsa44Keygen,
  signMessage,
  toHex,
  verifyMessageFalcon512,
  verifyMessageHash,
  verifyMessageMlDsa44,
  xmssFromSecrets,
  xmssKeygen,
  type HashSigner,
  type VectorKey,
} from "@quantum-ready/vector-kit";

export type MemberScheme = "falcon512" | "mldsa44" | "xmss";
export const MEMBER_SCHEMES: MemberScheme[] = ["falcon512", "mldsa44", "xmss"];

/** A scheme from the command line: the name the Challenge 8 page gives (`brokenScheme`), or its label. */
export function schemeFromArg(arg: string): MemberScheme {
  const s = arg.trim().toLowerCase().replace(/[-_ ]/g, "");
  const found = MEMBER_SCHEMES.find(
    (m) =>
      m === s ||
      (m === "falcon512" && s === "falcon") ||
      (m === "mldsa44" && s === "mldsa"),
  );
  if (!found)
    throw new Error(`Unknown scheme "${arg}" (use falcon512, mldsa44 or xmss)`);
  return found;
}

type KeyFile =
  | { scheme: "falcon512" | "mldsa44"; publicKey: string; secretKey: string }
  | {
      scheme: "xmss";
      identity: string;
      secrets: string;
      parameter: string;
      nextLeaf: number;
    };

export const keyPath = (dir: string, scheme: MemberScheme) =>
  join(dir, `${scheme}-key.json`);

/** Generate a key of `scheme` and write it (refuses to overwrite). */
export async function createKey(
  dir: string,
  scheme: MemberScheme,
): Promise<VectorKey> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let body: KeyFile;
  if (scheme === "xmss") {
    const k = xmssKeygen();
    body = {
      scheme,
      identity: toHex(k.publicKey),
      secrets: toHex(k.secrets.secrets),
      parameter: toHex(k.secrets.parameter),
      nextLeaf: 0,
    };
  } else {
    const k = scheme === "falcon512" ? falcon512Keygen() : mldsa44Keygen();
    body = {
      scheme,
      publicKey: toHex(k.publicKey),
      secretKey: toHex(k.secretKey),
    };
  }
  const path = keyPath(dir, scheme);
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(body, null, 2) + "\n");
  } finally {
    await file.close();
  }
  return loadKey(dir, scheme)!;
}

/** Load the key of `scheme` from `dir`, or null if there is none. */
export function loadKey(dir: string, scheme: MemberScheme): VectorKey | null {
  const path = keyPath(dir, scheme);
  if (!existsSync(path)) return null;
  const json = JSON.parse(readFileSync(path, "utf8")) as KeyFile;
  if (json.scheme !== scheme)
    throw new Error(`${path} holds a ${json.scheme} key, not ${scheme}`);
  if (json.scheme === "xmss") {
    const key = xmssFromSecrets(
      fromHex(json.secrets),
      fromHex(json.parameter),
      json.nextLeaf,
    );
    const fileLeaf = () =>
      (
        JSON.parse(readFileSync(path, "utf8")) as Extract<
          KeyFile,
          { scheme: "xmss" }
        >
      ).nextLeaf;
    const signer: HashSigner = {
      requireNextLeafAtLeast: (min: number) =>
        key.signer.requireNextLeafAtLeast(min),
      // The leaf the next signature uses: the transaction names the leaf after it, so the kit asks first.
      nextLeaf: () => Math.max(key.nextLeaf, fileLeaf()),
      sign(message: Uint8Array) {
        const current = JSON.parse(readFileSync(path, "utf8")) as Extract<
          KeyFile,
          { scheme: "xmss" }
        >;
        const leaf = Math.max(key.nextLeaf, current.nextLeaf);
        key.signer.requireNextLeafAtLeast(leaf);
        writeFileSync(
          path,
          JSON.stringify({ ...current, nextLeaf: leaf + 1 }, null, 2) + "\n",
          { mode: 0o600 },
        );
        return key.signer.sign(message);
      },
    };
    return { scheme: "xmss", identity: fromHex(json.identity), signer };
  }
  const keypair = {
    publicKey: fromHex(json.publicKey),
    secretKey: fromHex(json.secretKey),
  };
  return json.scheme === "falcon512"
    ? { scheme: "falcon512", keypair }
    : { scheme: "mldsa44", keypair };
}

/** Move a key file out of the way once its key no longer signs for any account. Returns the new path. */
export function retireKey(dir: string, scheme: MemberScheme): string | null {
  const path = keyPath(dir, scheme);
  if (!existsSync(path)) return null;
  const retired = join(dir, `${scheme}-key.retired-${Date.now()}.json`);
  renameSync(path, retired);
  return retired;
}

/**
 * Prove that this machine can sign with `key`: sign a random 32-byte message exactly as a Vector
 * transaction would be signed, and verify the signature against the public key, offline. Throws if
 * it does not verify.
 *
 * Run it on a NEW key before migrating an account to it. `Migrate` is signed by the old key only:
 * the program never sees a signature of the new one, so an account migrated to a key you cannot sign
 * with (a corrupt file, a public key copied from somewhere else) is lost, with everything it controls.
 *
 * For XMSS the test spends one of the key's 256 leaves (the key file records it).
 */
export function proveKeySigns(key: VectorKey): void {
  const message = crypto.getRandomValues(new Uint8Array(32));
  const signature = signMessage(key, message);
  const ok =
    key.scheme === "falcon512"
      ? verifyMessageFalcon512(key.keypair.publicKey, message, signature)
      : key.scheme === "mldsa44"
        ? verifyMessageMlDsa44(key.keypair.publicKey, message, signature)
        : key.scheme === "xmss"
          ? verifyMessageHash("xmss", key.identity, message, signature)
          : false;
  if (!ok)
    throw new Error(
      `The ${key.scheme} key does not produce a signature its own public key accepts. Do not migrate to it.`,
    );
}
