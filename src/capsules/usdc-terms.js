// Shared by the payer and merchant. The mint, precision and cluster are
// independent of the submitted review and the wallet's token metadata.
import { wallet } from "./payment-terms.js";
import { mainnetGenesis } from "./devnet-rpc.js";
import { createTokenTransferMessage, reviewTokenTransfer } from "./token.js";
import { amount as units } from "./wire.js";

// https://developers.circle.com/stablecoins/usdc-contract-addresses
export const usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export function usdcTerms(input, challenge, sender, recipient, amount) {
  if (typeof challenge !== "string" || !/^[0-9a-f]{64}$/.test(challenge))
    throw Error("Expected a 32-byte lowercase hex payment challenge.");
  // One payer, five static keys, one TransferChecked and no address lookups.
  if (
    !(input instanceof Uint8Array) ||
    !(input.buffer instanceof ArrayBuffer) ||
    input.length !== 216 ||
    input[0] !== 0x80
  )
    throw Error("Expected an unsigned v0 USDC payment message.");
  const message = new Uint8Array(input);
  units(amount);
  const policy = Object.freeze({
    kind: "spl-transfer",
    genesisHash: mainnetGenesis,
    sender: wallet(sender),
    recipient: wallet(recipient),
    mint: usdcMint,
    decimals: 6,
    maxAmount: amount,
  });
  const transfer = reviewTokenTransfer(message, policy);
  if (transfer.format !== "v0" || transfer.amount !== amount)
    throw Error("Payment message does not match the exact USDC amount.");
  const canonical = createTokenTransferMessage(transfer);
  if (!canonical.every((value, i) => message[i] === value))
    throw Error("Expected the canonical v0 USDC payment message.");
  return { message, policy, transfer };
}
