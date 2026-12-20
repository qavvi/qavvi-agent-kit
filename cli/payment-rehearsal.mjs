// Opt-in local rehearsal. The only remote calls are to the pinned Capsule
// review service and its public hardware verification data. No RPC client,
// connected wallet, custom input, disk writes or broadcast.
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { createTransferMessage } from "../src/capsules/solana.js";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import {
  createPaymentRecovery,
  openPaymentRecovery,
} from "../src/capsules/payment-recovery.js";

function check(ok) {
  if (!ok) throw Error("The local payment rehearsal failed.");
}

export async function rehearsePayment(review) {
  const load = createRequire(import.meta.url);
  const { LiteSVM, FailedTransactionMetadata } = load("litesvm");
  const { getTransactionDecoder, getTransactionEncoder } = load("@solana/kit");
  const vm = new LiteSVM().withBlockhashCheck(true).withSigverify(true);
  const secret = randomBytes(32);
  try {
    const publicKey = ed25519.getPublicKey(secret);
    const sender = bs58.encode(publicKey);
    const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
    const lamports = "1000000";
    const fee = 5000;
    const challenge = randomBytes(32).toString("hex");
    const recentBlockhash = vm.latestBlockhash();
    const message = createTransferMessage({
      sender,
      recipient,
      lamports,
      recentBlockhash,
      format: "v0",
    });
    vm.setAccount({
      address: sender,
      lamports: 3000000n,
      programAddress: "11111111111111111111111111111111",
      executable: false,
      data: new Uint8Array(),
      space: 0n,
    });
    const guard = await review({
      sender,
      recipient,
      lamports,
      challenge,
      message,
    });
    const decode = (wire) => {
      const tx = getTransactionDecoder().decode(wire);
      check(Buffer.from(getTransactionEncoder().encode(tx)).equals(wire));
      return tx;
    };

    // Test doubles for a Wallet Standard signer and its read-only connection.
    // The genesis value selects the SDK's mainnet review policy only.
    const chains = ["solana:mainnet"];
    const feature = "solana:signTransaction";
    const account = { publicKey, address: sender, chains, features: [feature] };
    const valueAtSlot = (value) => ({ context: { slot: 1 }, value });
    const valid = (hash) => valueAtSlot(hash === vm.latestBlockhash());
    const connection = {
      getGenesisHash: () => mainnetGenesis,
      isBlockhashValid: valid,
    };
    let consumed = false;
    const signedTransaction = await guard.sign({
      wallet: {
        version: "1.0.0",
        accounts: [account],
        chains,
        features: {
          [feature]: {
            version: "1.0.0",
            supportedTransactionVersions: [0],
            signTransaction({ transaction, account: selected, chain }) {
              check(consumed && account === selected && chain === chains[0]);
              check(Buffer.from(transaction.subarray(65)).equals(message));
              const signedTransaction = transaction.slice();
              signedTransaction.set(ed25519.sign(message, secret), 1);
              return [{ signedTransaction }];
            },
          },
        },
      },
      account,
      connection,
      preflight: {
        maxFeeLamports: String(fee),
        allowDisclosure: (proof) => proof.hardwareVerified === true,
        rpc(method, [first]) {
          if (method === "getGenesisHash") return mainnetGenesis;
          if (method === "isBlockhashValid") return valid(first);
          if (method === "getFeeForMessage") {
            check(first === Buffer.from(message).toString("base64"));
            return valueAtSlot(fee);
          }
          check(method === "simulateTransaction");
          const unsigned = Buffer.from(first, "base64");
          check(unsigned.subarray(65).equals(message));
          // Only unsigned preflight skips signature checks. Actual execution
          // below requires the original signed wire and the VM's blockhash.
          try {
            const preview = vm
              .withSigverify(false)
              .simulateTransaction(decode(unsigned));
            check(!(preview instanceof FailedTransactionMetadata));
          } finally {
            vm.withSigverify(true);
          }
          return valueAtSlot({ fee, err: null });
        },
      },
      confirm({ transfer, hardwareVerified, preflight }) {
        return (
          hardwareVerified === true &&
          transfer.sender === sender &&
          transfer.recipient === recipient &&
          transfer.lamports === lamports &&
          preflight.simulated === true &&
          preflight.feeLamports === String(fee)
        );
      },
      consume(value, expires) {
        check(!consumed && value === challenge && Date.now() < expires);
        consumed = true;
        return true;
      },
    });
    secret.fill(0);
    const passphrase = randomBytes(32).toString("hex");
    const archive = await createPaymentRecovery({
      review: guard.review,
      signedTransaction,
      passphrase,
    });
    const result = vm.sendTransaction(decode(signedTransaction));
    check(!(result instanceof FailedTransactionMetadata));
    const recovered = await openPaymentRecovery(
      JSON.parse(JSON.stringify(archive)),
      passphrase,
    );
    check(recovered.signature === bs58.encode(result.signature()));
    check(
      vm.getBalance(sender) === 1995000n &&
        vm.getBalance(recipient) === 1000000n,
    );
    return {
      scope: "local-payment-rehearsal",
      hardwareReview: "Intel TDX / ML-DSA-65",
      wallet: "disposable local Ed25519 signer",
      execution: "LiteSVM",
      feeLamports: fee,
      recoveredSignatureMatches: true,
      balanceChangesVerified: true,
      submittedToNetwork: false,
      mainnetSettlementVerified: false,
    };
  } finally {
    secret.fill(0);
  }
}
