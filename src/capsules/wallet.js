import bs58 from "bs58";
import { inspectSolanaTransaction, signReviewedTransfer } from "./solana.js";
import { amount, fields } from "./wire.js";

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

const encode = (bytes) => btoa(String.fromCharCode(...bytes));

// Local wallet policy. Never add RPC settings or simulation output to the
// signed Capsule, and never accept a provider URL from a transaction.
function walletPreflight(settings, connection, message, selected) {
  const names = ["rpc", "allowDisclosure", "maxFeeLamports"];
  if (Object.hasOwn(settings ?? {}, "simulate")) names.push("simulate");
  const policy = fields(settings, names);
  const { rpc, allowDisclosure, maxFeeLamports } = policy;
  const simulate = Object.hasOwn(policy, "simulate") ? policy.simulate : false;
  const limit = amount(maxFeeLamports);
  check(
    typeof rpc === "function" &&
      typeof allowDisclosure === "function" &&
      typeof simulate === "boolean",
    "Preflight requires a trusted RPC, disclosure approval and a valid policy.",
  );
  check(
    message instanceof Uint8Array &&
      message.length > 0 &&
      message.length <= 1167,
    "Invalid preflight message.",
  );
  const bytes = new Uint8Array(message);
  const unsigned = new Uint8Array(65 + bytes.length);
  unsigned[0] = 1;
  unsigned.set(bytes, 65);
  let minContextSlot = 0;
  let disclosedReview;
  let approvedReview;
  function observe(slot) {
    check(
      Number.isSafeInteger(slot) && slot > 0 && slot >= minContextSlot,
      "Stale or invalid preflight slot. Request a new review.",
    );
    minContextSlot = slot;
  }
  function active(review) {
    selected();
    const now = Date.now();
    check(
      review.issuedAt <= now + 15000 && now < review.expiresAt,
      "Capsule expired during wallet preflight.",
    );
  }
  async function request(review, method, params) {
    active(review);
    let result;
    try {
      // Only the parsed JSON-RPC result crosses this boundary. Do not expose
      // provider logs, raw errors or transaction data to the confirmation UI.
      result = structuredClone(await rpc(method, params));
      if (method !== "getGenesisHash")
        result = fields(result, ["context", "value"]);
    } catch {
      throw Error("Wallet preflight RPC failed.");
    }
    active(review);
    if (method === "getGenesisHash") {
      check(result === review.policy.genesisHash, "Wrong preflight network.");
      return;
    }
    observe(result.context?.slot);
    return result.value;
  }
  async function inspect(review) {
    await request(review, "getGenesisHash", []);
    // Use a current confirmed blockhash check as the slot floor even for a
    // simple SOL transfer, which needs no token account snapshots.
    const config = () => ({ commitment: "confirmed", minContextSlot });
    const valid = await request(review, "isBlockhashValid", [
      review.transfer.recentBlockhash,
      config(),
    ]);
    check(valid === true, "Blockhash invalid during wallet preflight.");
    const fee = await request(review, "getFeeForMessage", [
      encode(bytes),
      config(),
    ]);
    check(
      Number.isSafeInteger(fee) && fee > 0 && BigInt(fee) <= limit,
      "Invalid network fee or fee exceeds the wallet limit.",
    );
    const feeLamports = String(fee);
    check(
      !approvedReview || feeLamports === approvedReview.preflight.feeLamports,
      "Network fee changed. Request a new review.",
    );
    if (simulate) {
      const result = await request(review, "simulateTransaction", [
        encode(unsigned),
        {
          ...config(),
          encoding: "base64",
          sigVerify: false,
          replaceRecentBlockhash: false,
        },
      ]);
      check(
        result &&
          Object.getPrototypeOf(result) === Object.prototype &&
          Object.hasOwn(result, "err") &&
          result.err === null &&
          // Agave 2.x omits the simulation fee. Require evidence of actual
          // execution there. A reported fee must always match the quote.
          (Object.hasOwn(result, "fee")
            ? result.fee === fee
            : result.unitsConsumed != null) &&
          result.replacementBlockhash == null &&
          (result.unitsConsumed == null ||
            (Number.isSafeInteger(result.unitsConsumed) &&
              result.unitsConsumed > 0)) &&
          (result.logs == null ||
            (Array.isArray(result.logs) &&
              result.logs.every((line) => typeof line === "string"))) &&
          !Object.hasOwn(result, "error"),
        "Simulation failed or returned inconsistent transaction details.",
      );
    }
    return Object.freeze({
      feeLamports,
      maxFeeLamports,
      simulated: simulate,
      slot: minContextSlot,
    });
  }
  return {
    message: bytes,
    async authorizeRpc(review) {
      active(review);
      const details = Object.freeze({ maxFeeLamports, simulate });
      if ((await allowDisclosure(review, details)) !== true) return false;
      active(review);
      disclosedReview = review;
      return true;
    },
    // Carry the core verifier's account slots into the fee and simulation
    // checks. Never allow the RPC view to go backwards across confirmation.
    connection: {
      getGenesisHash() {
        active(disclosedReview);
        return connection.getGenesisHash();
      },
      async getMultipleAccountsInfoAndContext(...args) {
        active(disclosedReview);
        const state = await connection.getMultipleAccountsInfoAndContext(
          ...args,
        );
        observe(state?.context?.slot);
        return state;
      },
      async isBlockhashValid(...args) {
        active(disclosedReview);
        const result = await connection.isBlockhashValid(...args);
        if (result?.context !== undefined) observe(result.context?.slot);
        return result;
      },
    },
    async preview(review) {
      check(
        disclosedReview?.commitment === review.commitment &&
          disclosedReview.reviewId === review.reviewId,
        "Preflight disclosure not approved.",
      );
      const preflight = await inspect(review);
      active(review);
      approvedReview = Object.freeze({ ...review, preflight });
      return approvedReview;
    },
    async recheck(transaction) {
      check(
        approvedReview &&
          transaction.length === unsigned.length &&
          unsigned.every((byte, i) => transaction[i] === byte),
        "Preflight transaction differs from reviewed bytes.",
      );
      await inspect(approvedReview);
      active(approvedReview);
    },
  };
}

// The app supplies an already authorized Wallet Standard account. An object
// copied from a transaction request is never a substitute for that selection.
export async function signWithWallet({
  wallet,
  account,
  confirm,
  consume,
  preflight,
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
  const guard =
    preflight === undefined
      ? undefined
      : walletPreflight(
          preflight,
          options.connection,
          options.message,
          selected,
        );
  // The signing core is shared with the measured hardware image. Obtain
  // disclosure consent here, before even the first token account read.
  // Freeze the input for both independent verification passes. Neither
  // user callbacks nor extensions can replace it while consent is pending.
  if (guard) {
    options.connection = guard.connection;
    options.message = guard.message;
    options.capsule = structuredClone(options.capsule);
    const inspected = await inspectSolanaTransaction(options);
    options.policy = inspected.policy;
    check(
      inspected.transfer.sender === sender &&
        inspected.transfer.format === format &&
        chains.get(inspected.policy.genesisHash) === chain,
      "Wallet selection differs from the verified review.",
    );
    check(
      (await guard.authorizeRpc(inspected)) === true,
      "Preflight disclosure not approved.",
    );
  }
  return signReviewedTransfer({
    ...options,
    async confirm(review) {
      check(
        review.transfer.sender === sender &&
          review.transfer.format === format &&
          chains.get(review.policy.genesisHash) === chain,
        "Wallet selection differs from the verified review.",
      );
      selected();
      return confirm(guard ? await guard.preview(review) : review);
    },
    consume(challenge, expiresAt) {
      selected();
      return consume(challenge, expiresAt);
    },
    async signTransaction(transaction) {
      // Claiming a challenge can involve asynchronous storage. Recheck the
      // selected capability immediately before its only invocation.
      if (guard) await guard.recheck(transaction);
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
