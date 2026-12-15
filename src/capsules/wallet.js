import bs58 from "bs58";
import { signReviewedTransfer } from "./solana.js";

const featureName = "solana:signTransaction";
// getGenesisHash on the three public Solana clusters. A caller-supplied
// "chain" string or a wallet's first advertised network cannot override this.
const chains = new Map([
  ["5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", "solana:mainnet"],
  ["EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", "solana:devnet"],
  ["4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY", "solana:testnet"],
]);

function check(ok, message) {
  if (!ok) throw Error(message);
}

function includes(list, value) {
  return Array.isArray(list) && list.includes(value);
}

// The app supplies an already authorized Wallet Standard account. An object
// copied from a transaction request is never a substitute for that selection.
export async function signWithWallet({
  wallet,
  account,
  confirm,
  consume,
  ...options
}) {
  check(
    typeof confirm === "function" && typeof consume === "function",
    "Confirmation and a one-use challenge store are required.",
  );
  const sender = options.policy?.sender;
  const chain = chains.get(options.policy?.genesisHash);
  check(chain, "Unsupported Solana genesis hash for Wallet Standard.");
  // This byte is only a preflight hint. The Capsule verifier fully decodes
  // the message before confirmation, including the version and sender.
  const format = options.message?.[0] === 0x80 ? "v0" : "legacy";
  const version = format === "v0" ? 0 : "legacy";
  const sign = wallet?.features?.[featureName]?.signTransaction;

  function selected() {
    check(
      wallet?.version === "1.0.0" &&
        account &&
        includes(wallet.accounts, account),
      "Select an authorized Wallet Standard account.",
    );
    const key = account.publicKey;
    check(
      account.address === sender &&
        key instanceof Uint8Array &&
        key.length === 32 &&
        bs58.encode(key) === sender,
      "Wallet account does not match the reviewed sender.",
    );
    check(
      includes(wallet.chains, chain) && includes(account.chains, chain),
      "Wallet or account does not support the reviewed chain.",
    );
    const feature = wallet.features?.[featureName];
    check(
      includes(account.features, featureName) &&
        feature?.version === "1.0.0" &&
        typeof sign === "function" &&
        sign === feature.signTransaction,
      "Wallet sign-only feature missing, unsupported or changed.",
    );
    check(
      includes(feature.supportedTransactionVersions, version),
      "Wallet does not support the reviewed transaction version.",
    );
    return feature;
  }

  selected();
  return signReviewedTransfer({
    ...options,
    confirm(review) {
      check(
        review.transfer.sender === sender &&
          review.transfer.format === format &&
          chains.get(review.policy.genesisHash) === chain,
        "Wallet selection differs from the verified review.",
      );
      selected();
      return confirm(review);
    },
    consume(challenge, expiresAt) {
      selected();
      return consume(challenge, expiresAt);
    },
    async signTransaction(transaction) {
      // Claiming a challenge can involve asynchronous storage. Recheck the
      // selected capability immediately before its only invocation.
      const feature = selected();
      const outputs = await sign.call(feature, { account, chain, transaction });
      selected();
      check(
        Array.isArray(outputs) && outputs.length === 1,
        "Expected exactly one Wallet Standard result.",
      );
      // The SDK checks the entire wire transaction and Ed25519 signature.
      return outputs[0]?.signedTransaction;
    },
  });
}
