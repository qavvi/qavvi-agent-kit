// Experimental, unsigned v0 wire format. A memo reference alone does not
// authenticate a receipt, prove settlement or authorize a wallet to sign.
import bs58 from "bs58";
import { mainnetGenesis } from "../../../src/capsules/devnet-rpc.js";
import { wallet } from "../../../src/capsules/payment-terms.js";
import { reviewTransfer } from "../../../src/capsules/transfer.js";

const memoId = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const memoKey = bs58.decode(memoId);
const prefix = "qavvi:review:v1:";
const memoSize = prefix.length + 64;
const plainSize = 152;
const anchoredSize = plainSize + 32 + 3 + memoSize;
const keysEnd = 5 + 3 * 32;
const instructions = keysEnd + 32;
const invalid = "Expected one canonical SOL transfer and a receipt digest.";

function copy(bytes, size) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== size) throw Error(invalid);
  return new Uint8Array(bytes);
}

export function anchorMessage(message, digest) {
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))
    throw Error(invalid);
  const plain = copy(message, plainSize);
  const sender = wallet(bs58.encode(plain.subarray(5, 37)));
  const recipient = wallet(bs58.encode(plain.subarray(37, 69)));
  if (sender === memoId || recipient === memoId) throw Error(invalid);
  // One signer, no Compute Budget instructions. Reserve room for the
  // expected fee in safe integer balance checks. Actual fees require RPC.
  reviewTransfer(plain, {
    genesisHash: mainnetGenesis,
    sender,
    recipient,
    maxLamports: String(Number.MAX_SAFE_INTEGER - 5000),
  });

  const memo = new TextEncoder().encode(prefix + digest);
  return Uint8Array.of(
    0x80, 1, 0, 2, 4, // v0, one signer, both programs read-only
    ...plain.subarray(5, keysEnd),
    ...memoKey,
    ...plain.subarray(keysEnd, instructions), // same recent blockhash
    2, // transfer, then memo
    ...plain.subarray(instructions + 1, plainSize - 1),
    3, 0, memoSize, // Memo v2, no accounts, one-byte compact length
    ...memo,
    0, // no lookup tables
  );
}

export function decodeAnchor(message) {
  const bytes = copy(message, anchoredSize);
  const digest = String.fromCharCode(...bytes.subarray(-65, -1));
  const plain = Uint8Array.of(
    0x80, 1, 0, 1, 3,
    ...bytes.subarray(5, keysEnd),
    ...bytes.subarray(keysEnd + 32, instructions + 32),
    1,
    ...bytes.subarray(instructions + 33, plainSize - 1 + 32),
    0,
  );
  // Reject every extra account, alternative encoding, privilege change,
  // program substitution and memo variation, even when all amounts match.
  const expected = anchorMessage(plain, digest);
  if (!expected.every((byte, index) => bytes[index] === byte))
    throw Error(invalid);
  return Object.freeze({ message: plain, digest });
}
