// The dedicated devnet CLI is the only caller that can broadcast. Wallet
// integrations never submit a transaction on behalf of the application.
import bs58 from "bs58";
import { devnetRpc, genesis } from "./devnet-rpc.js";
import { createTransferMessage, reviewSolanaTransaction } from "./solana.js";
import { createSolanaReview, verifySolanaReview } from "./review.js";
import { signWithWallet } from "./wallet.js";
import { normalizePolicy } from "./transfer.js";

const amount = 1_000_000;
const maxFee = 10_000;
const encode = (bytes) => Buffer.from(bytes).toString("base64");
function check(value, error) {
  if (!value) throw Error(error);
}

export async function runDevnet({
  policy: input,
  workerPin,
  verifyHardware,
  transport,
  wallet,
  account,
  store,
  confirm,
  reserve,
  walletPolicy = false,
  probeOnly = false,
  fetch: fetcher = globalThis.fetch,
}) {
  const policy = normalizePolicy(input);
  check(
    policy.genesisHash === genesis && policy.maxLamports === String(amount),
    "Expected the dedicated 0.001 SOL devnet policy.",
  );
  check(typeof verifyHardware === "function", "TDX verification is required.");
  check(typeof walletPolicy === "boolean", "Invalid TDX policy mode.");
  const rpc = (method, params = []) => devnetRpc(fetcher, method, params);
  const connection = {
    getGenesisHash: () => rpc("getGenesisHash"),
    isBlockhashValid: (hash, options) =>
      rpc("isBlockhashValid", [hash, options]),
  };
  async function network() {
    check(
      (await connection.getGenesisHash()) === genesis,
      "Wrong Solana network.",
    );
  }
  await network();
  const finalized = { commitment: "finalized" };
  if (!probeOnly) {
    const { value: balance } = await rpc("getBalance", [
      policy.sender,
      finalized,
    ]);
    const rent = await rpc("getMinimumBalanceForRentExemption", [0, finalized]);
    check(
      Number.isSafeInteger(rent) &&
        rent >= 0 &&
        rent <= amount &&
        Number.isSafeInteger(balance) &&
        balance >= amount + maxFee + rent,
      "Check devnet funding and rent minimum.",
    );
  }
  const { value: block } = await rpc("getLatestBlockhash", [finalized]);
  const message = createTransferMessage({
    sender: policy.sender,
    recipient: policy.recipient,
    lamports: String(amount),
    recentBlockhash: block.blockhash,
    format: "v0",
  });
  const challenge = store.issue();
  const context = { policy, message, workerPin, challenge, verifyHardware };
  const disclosure = await reviewSolanaTransaction({
    ...context,
    transport,
    walletPolicy,
  });
  const review = await createSolanaReview({ ...context, ...disclosure });
  if (probeOnly) {
    // Change the amount *within* the ceiling so that the exact-byte check,
    // rather than the spending limit, must distinguish the two messages.
    const changed = await verifySolanaReview({
      review,
      workerPin,
      verifyHardware,
      candidate: createTransferMessage({
        sender: policy.sender,
        recipient: policy.recipient,
        lamports: String(amount - 1),
        recentBlockhash: block.blockhash,
        format: "v0",
      }),
    });
    check(
      changed.verified.hardwareVerified &&
        !changed.matches &&
        changed.changes.length === 1 &&
        changed.changes[0].field === "Amount (lamports)" &&
        changed.changes[0].before === String(amount) &&
        changed.changes[0].after === String(amount - 1),
      "The reviewed amount change went undetected.",
    );
    const { expiresAt } = changed.verified;
    check(
      store.consume(challenge, expiresAt) === true &&
        store.consume(challenge, expiresAt) === false &&
        Date.now() < expiresAt,
      "The probe challenge expired or failed its replay check.",
    );
    return;
  }
  const wire = await signWithWallet({
    ...context,
    ...disclosure,
    wallet,
    account,
    connection,
    consume: store.consume,
    async confirm(verified) {
      if (
        !verified.hardwareVerified ||
        verified.transfer.lamports !== String(amount) ||
        (await confirm(verified, maxFee)) !== true
      )
        return false;
      // Only disclose the message to RPC after approval. No spendable
      // signature leaves the device until after durable reservation.
      const { value: fee } = await rpc("getFeeForMessage", [
        encode(message),
        finalized,
      ]);
      check(
        Number.isSafeInteger(fee) && fee > 0 && fee <= maxFee,
        "Unexpected devnet fee.",
      );
      const unsigned = new Uint8Array(65 + message.length);
      unsigned[0] = 1;
      unsigned.set(message, 65);
      const { value } = await rpc("simulateTransaction", [
        encode(unsigned),
        {
          encoding: "base64",
          commitment: "confirmed",
          sigVerify: false,
          replaceRecentBlockhash: false,
        },
      ]);
      check(
        value?.err === null && (value.fee === undefined || value.fee === fee),
        "Simulation failed. Nothing submitted.",
      );
      return true;
    },
  });
  const checked = await verifySolanaReview({
    review,
    workerPin,
    verifyHardware,
    candidate: wire,
    format: "transaction",
  });
  check(
    checked.matches &&
      checked.signature === "verified" &&
      checked.verified.hardwareVerified,
    "Wallet or hardware verification failed.",
  );
  const signature = bs58.encode(wire.subarray(1, 65));
  const signed = encode(wire);
  await network();
  check(
    (
      await connection.isBlockhashValid(block.blockhash, {
        commitment: "confirmed",
      })
    )?.value === true,
    "Expired blockhash. Nothing submitted.",
  );
  // Persist the signed intent before sending. Even if the response is lost,
  // restarting must never cause a second transaction to be sent.
  check(
    Date.now() < checked.verified.expiresAt,
    "Review expired. Nothing submitted.",
  );
  check(
    (await reserve({ review, signature, workerPin })) === true,
    "Submission already reserved.",
  );
  check(
    Date.now() < checked.verified.expiresAt,
    "Review expired. Nothing submitted.",
  );
  const result = await rpc("sendTransaction", [
    signed,
    {
      encoding: "base64",
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 0,
    },
  ]);
  check(
    result === signature,
    "Unexpected transaction ID. Check status without resending.",
  );
  return signature;
}
