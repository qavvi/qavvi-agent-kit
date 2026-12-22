/**
 * Settings for every script in this project. Everything is an environment variable with a devnet
 * default, so nothing secret lives in code.
 *
 *   RPC_URL            default https://api.devnet.solana.com (required for signing)
 *   BUILDER_KEYPAIR    default ~/.config/quantum-ready/builder-keypair.json (your challenge 1 key: pays fees)
 *   FALCON_KEYPAIR     default ~/.config/quantum-ready/qavvi-falcon-devnet.json (your Falcon-512 key: git-ignored, never commit it)
 *   VECTOR_PROGRAM_ID  default DbtwJUKgyCDmYds6k1137Pq28hX9g12LtfCWLkDHAzib (Vector on devnet, as Airlock deploys it;
 *                      the Falcon-512 verifier program is the kit's FALCON512_VERIFIER)
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  address,
  createKeyPairSignerFromBytes,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import {
  VECTOR_PROGRAM_ID as DEFAULT_VECTOR_PROGRAM_ID,
  setSendHooks,
} from "@quantum-ready/vector-kit";

// Print each transaction's signature as soon as the RPC has it, before waiting for confirmation: if the
// wait then fails (a timeout, a rate limit), you still know which transaction to look up before sending
// again. Also say when an RPC call is retried (HTTP 429 from the public devnet RPC is common).
setSendHooks({
  onSignature: (signature) =>
    console.log(`Sent ${signature}, waiting for confirmation...`),
  onRetry: ({ label, attempt, delayMs }) =>
    console.warn(
      `RPC busy (${label}): retry ${attempt} in ${(delayMs / 1000).toFixed(1)} s`,
    ),
});

export const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
export const BUILDER_KEYPAIR = expandHome(
  process.env.BUILDER_KEYPAIR ?? "~/.config/quantum-ready/builder-keypair.json",
);
export const FALCON_KEYPAIR = expandHome(
  process.env.FALCON_KEYPAIR ??
    "~/.config/quantum-ready/qavvi-falcon-devnet.json",
);
export const VECTOR_PROGRAM_ID: Address = process.env.VECTOR_PROGRAM_ID
  ? address(process.env.VECTOR_PROGRAM_ID)
  : DEFAULT_VECTOR_PROGRAM_ID;

export function expandHome(path: string): string {
  return path.startsWith("~/")
    ? resolve(homedir(), path.slice(2))
    : resolve(path);
}

/** Load a `solana-keygen`-style keypair file (a JSON array of 64 bytes): your builder key. */
export async function loadKeypair(
  path: string = BUILDER_KEYPAIR,
): Promise<KeyPairSigner> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(
      `No builder keypair at ${path}. Use the key you linked in challenge 1 (or set BUILDER_KEYPAIR).`,
    );
  }
  return createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(text) as number[]),
  );
}

export const SOL = 1_000_000_000n;
export const formatSol = (lamports: bigint) => `${Number(lamports) / 1e9} SOL`;
