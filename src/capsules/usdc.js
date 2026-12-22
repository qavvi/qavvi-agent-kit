// A fixed mainnet asset with existing associated accounts on both sides.
// No keys, RPC or wallet are needed to prepare a message.
import { wallet } from "./payment-terms.js";
import { createTokenTransferMessage } from "./token.js";
import { usdcMint } from "./usdc-terms.js";
import { amount as units, fields } from "./wire.js";

export { usdcMint };
export { reviewMainnetUsdcPayment } from "./usdc-guard.js";
export {
  verifyMainnetUsdcPayment,
  claimMainnetUsdcPayment,
} from "./usdc-settlement.js";

export function createMainnetUsdcPayment(options) {
  const { sender, recipient, amount, recentBlockhash } = fields(options, [
    "sender",
    "recipient",
    "amount",
    "recentBlockhash",
  ]);
  units(amount);
  return createTokenTransferMessage({
    sender: wallet(sender),
    recipient: wallet(recipient),
    mint: usdcMint,
    decimals: 6,
    amount,
    recentBlockhash,
    format: "v0",
  });
}

// Only accept plain decimal strings. Never round user input or convert
// through a JS number, even for very small payments.
export function parseUsdcAmount(value) {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/.test(value)
  )
    throw Error(
      "Expected a positive USDC amount with up to six decimal places.",
    );
  const [whole, fraction = ""] = value.split(".");
  return units((whole + fraction.padEnd(6, "0")).replace(/^0+/, "")).toString();
}

export function formatUsdcAmount(amount) {
  const padded = units(amount).toString().padStart(7, "0");
  const fraction = padded.slice(-6).replace(/0+$/, "");
  return padded.slice(0, -6) + (fraction ? "." + fraction : "");
}

export {
  createUsdcPaymentRecovery,
  unlockUsdcPaymentRecovery,
  verifyUsdcPaymentRecovery,
  usdcPaymentRecoveryVersion,
} from "./usdc-recovery.js";
