// The live and archived checks use the same audit domain, policy and pins.
// A hardware audit can only attest to a post-settlement review.
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { mainnetGenesis } from "./devnet-rpc.js";
import { inspectSolanaTransaction } from "./solana.js";
import { address, fields } from "./wire.js";

export const version = "qavvi-public-payment-audit-v1";
const invalid = "Expected a public post-settlement audit for this transfer.";

export function auditInput(
  {
    signature,
    slot,
    blockhash,
    transactionIndex: index,
    sender,
    recipient,
    lamports,
  },
  message,
) {
  // This domain binds the commitment to an observed block and the actual
  // signature. It cannot be reused as a merchant's original payment review.
  const challenge = bytesToHex(
    sha256(
      new TextEncoder().encode(
        JSON.stringify([
          version,
          mainnetGenesis,
          signature,
          slot,
          blockhash,
          index,
        ]),
      ),
    ),
  );
  const policy = {
    genesisHash: mainnetGenesis,
    sender,
    recipient,
    maxLamports: lamports,
  };
  return { message, policy, challenge };
}

export async function authenticate(input, capsule, salt, trust) {
  if (capsule?.evidence?.manifest?.model !== "qavvi/solana-tdx-wallet-v1")
    throw Error(invalid);
  const result = await inspectSolanaTransaction({
    ...input,
    ...trust,
    capsule,
    opening: salt,
  });
  if (result.hardwareVerified !== true) throw Error(invalid);
  return result;
}

export function auditRecord(audit, expectedSignature) {
  const record = fields(audit, [
    "version",
    "signature",
    "slot",
    "transactionIndex",
    "blockhash",
    "publicSalt",
    "capsule",
  ]);
  if (
    record.version !== version ||
    record.signature !== expectedSignature ||
    !Number.isSafeInteger(record.slot) ||
    record.slot < 1 ||
    !Number.isSafeInteger(record.transactionIndex) ||
    record.transactionIndex < 0 ||
    typeof record.publicSalt !== "string" ||
    !/^[0-9a-f]{64}$/.test(record.publicSalt) ||
    record.capsule?.evidence?.manifest?.model !== "qavvi/solana-tdx-wallet-v1"
  )
    throw Error(invalid);
  address(record.blockhash);
  return record;
}

export function checkPosition(summary, record) {
  if (
    summary.slot !== record.slot ||
    summary.blockhash !== record.blockhash ||
    summary.transactionIndex !== record.transactionIndex
  )
    throw Error("The public audit disagrees with the finalized block.");
}
