// Opt-in USDC checkout using an isolated VM. The review service receives a
// synthetic payment. Only LiteSVM receives signed bytes. No RPC or file I/O.
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import {
  associatedTokenAddress,
  TOKEN_PROGRAM_ID,
} from "../src/capsules/token.js";
import { createMainnetUsdcPayment, usdcMint } from "../src/capsules/usdc.js";

const units = 1_000_000n;
const fee = 5000;
const system = "11111111111111111111111111111111";

function check(ok) {
  if (!ok) throw Error("The local USDC rehearsal failed.");
}

// Synthetic classic SPL Mint and Account layouts. Expect every byte except
// the two amount fields to stay unchanged, including account authorities.
function accounts(vm, sender, recipient) {
  const source = associatedTokenAddress(sender, usdcMint);
  const destination = associatedTokenAddress(recipient, usdcMint);
  const starting = 1_750_000n;
  const incoming = 125_000n;
  const mint = Buffer.alloc(82);
  mint.writeBigUInt64LE(starting + incoming, 36);
  mint[44] = 6;
  mint[45] = 1;
  function balance(owner, amount) {
    const data = Buffer.alloc(165);
    data.set(bs58.decode(usdcMint));
    data.set(bs58.decode(owner), 32);
    data.writeBigUInt64LE(amount, 64);
    data[108] = 1;
    return data;
  }
  function expected(paid) {
    const delta = paid ? units : 0n;
    const payer = paid ? 3_000_000n - BigInt(fee) : 3_000_000n;
    return [
      [usdcMint, mint],
      [source, balance(sender, starting - delta)],
      [destination, balance(recipient, incoming + delta)],
      [sender, Buffer.alloc(0)],
    ].map(([address, data]) => ({
      address,
      data,
      executable: false,
      programAddress: address === sender ? system : TOKEN_PROGRAM_ID,
      space: BigInt(data.length),
      lamports:
        address === sender
          ? payer
          : vm.minimumBalanceForRentExemption(BigInt(data.length)),
    }));
  }
  for (const account of expected(false)) vm.setAccount(account);
  function verify(paid) {
    return expected(paid).map((entry) => {
      const actual = vm.getAccount(entry.address);
      check(
        actual.exists &&
          actual.address === entry.address &&
          actual.programAddress === entry.programAddress &&
          actual.executable === false &&
          actual.lamports === entry.lamports &&
          actual.space === entry.space &&
          entry.data.equals(actual.data),
      );
      return actual;
    });
  }
  verify(false);
  return {
    source,
    destination,
    verify,
    read(keys, commitment) {
      check(commitment === "confirmed" && keys.length === 3);
      const snapshot = verify(false);
      return keys.map((key, index) => {
        const { address, data, executable, programAddress } = snapshot[index];
        check(key.toBase58() === address);
        return { data, executable, owner: programAddress };
      });
    },
  };
}

export async function rehearseUsdcPayment(review) {
  const load = createRequire(import.meta.url);
  const { LiteSVM, FailedTransactionMetadata } = load("litesvm");
  const { getTransactionDecoder, getTransactionEncoder } = load("@solana/kit");
  const vm = new LiteSVM().withBlockhashCheck(true).withSigverify(true);
  vm.warpToSlot(1n);
  const decode = (wire) => {
    const tx = getTransactionDecoder().decode(wire);
    check(Buffer.from(getTransactionEncoder().encode(tx)).equals(wire));
    return tx;
  };
  const secret = randomBytes(32);
  try {
    const publicKey = ed25519.getPublicKey(secret);
    const sender = bs58.encode(publicKey);
    const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
    const state = accounts(vm, sender, recipient);
    const amount = String(units);
    const challenge = randomBytes(32).toString("hex");
    const recentBlockhash = vm.latestBlockhash();
    const message = createMainnetUsdcPayment({
      sender,
      recipient,
      amount,
      recentBlockhash,
    });
    const encoded = Buffer.from(message).toString("base64");
    const guard = await review({
      sender,
      recipient,
      amount,
      challenge,
      message: message.slice(),
    });
    const unsigned = Buffer.concat([Buffer.of(1), Buffer.alloc(64), message]);
    const chains = ["solana:mainnet"];
    const feature = "solana:signTransaction";
    const account = { publicKey, address: sender, chains, features: [feature] };
    const bank = (value) => ({
      context: { slot: Number(vm.getClock().slot) },
      value,
    });
    const valid = (hash) => bank(hash === vm.latestBlockhash());
    let reads = 0;
    let simulations = 0;
    let consumed = false;
    let signed = false;
    const wire = await guard.sign({
      wallet: {
        version: "1.0.0",
        accounts: [account],
        chains,
        features: {
          [feature]: {
            version: "1.0.0",
            supportedTransactionVersions: [0],
            signTransaction({ transaction, account: selected, chain }) {
              check(!signed && consumed && reads === 2 && simulations === 2);
              check(
                account === selected &&
                  chain === chains[0] &&
                  unsigned.equals(transaction),
              );
              signed = true;
              const signedTransaction = transaction.slice();
              signedTransaction.set(ed25519.sign(message, secret), 1);
              return [{ signedTransaction }];
            },
          },
        },
      },
      account,
      // The genesis value selects mainnet review policy. All state, including
      // the blockhash, mint and both token accounts, comes from this VM only.
      connection: {
        getGenesisHash: () => mainnetGenesis,
        isBlockhashValid: valid,
        getMultipleAccountsInfoAndContext(keys, commitment) {
          reads++;
          return bank(state.read(keys, commitment));
        },
      },
      preflight: {
        maxFeeLamports: String(fee),
        allowDisclosure: (proof, details) =>
          proof.hardwareVerified === true && details.simulate === true,
        rpc(method, [first]) {
          if (method === "getGenesisHash") return mainnetGenesis;
          if (method === "isBlockhashValid") return valid(first);
          if (method === "getFeeForMessage") {
            check(first === encoded);
            return bank(fee);
          }
          check(method === "simulateTransaction");
          check(Buffer.from(first, "base64").equals(unsigned));
          let preview;
          try {
            // Only these two unsigned previews omit signature verification.
            preview = vm
              .withSigverify(false)
              .simulateTransaction(decode(unsigned));
          } finally {
            vm.withSigverify(true);
          }
          check(!(preview instanceof FailedTransactionMetadata));
          state.verify(false);
          simulations++;
          return bank({
            err: null,
            unitsConsumed: Number(preview.meta().computeUnitsConsumed()),
          });
        },
      },
      confirm({ transfer, hardwareVerified, preflight }) {
        return (
          hardwareVerified === true &&
          transfer.sender === sender &&
          transfer.recipient === recipient &&
          transfer.source === state.source &&
          transfer.destination === state.destination &&
          transfer.mint === usdcMint &&
          transfer.decimals === 6 &&
          transfer.recentBlockhash === recentBlockhash &&
          transfer.amount === amount &&
          preflight.simulated === true &&
          preflight.feeLamports === String(fee)
        );
      },
      consume(value, expiresAt) {
        check(!consumed && value === challenge && Date.now() < expiresAt);
        consumed = true;
        return true;
      },
    });
    secret.fill(0);
    check(
      signed && wire[0] === 1 && Buffer.from(wire.subarray(65)).equals(message),
    );
    const result = vm.sendTransaction(decode(wire));
    check(!(result instanceof FailedTransactionMetadata));
    check(Buffer.from(result.signature()).equals(wire.subarray(1, 65)));
    state.verify(true);
    return {
      scope: "local-usdc-rehearsal",
      hardwareReview: "Intel TDX / ML-DSA-65",
      wallet: "disposable local Ed25519 signer",
      execution: "LiteSVM",
      amount,
      decimals: 6,
      feeLamports: fee,
      simulations,
      signatureMatches: true,
      balanceChangesVerified: true,
      submittedToNetwork: false,
      mainnetSettlementVerified: false,
    };
  } finally {
    secret.fill(0);
  }
}
