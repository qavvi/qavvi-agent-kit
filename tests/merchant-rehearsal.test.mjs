// End-to-end merchant HTTP boundary. Private temporary ledger, local reviewer,
// synthetic hardware evidence and RPC, real wallet signatures and VM execution.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { associatedTokenAddress, createSolanaWorker } from "qavvi-agent-kit/solana";
import { createMerchantHandler } from "../examples/solana/merchant/handler.mjs";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import { TOKEN_PROGRAM_ID } from "../src/capsules/token.js";

const load = createRequire(import.meta.url);
let skip = false;
try {
  load.resolve("litesvm");
  load.resolve("@solana/kit");
} catch {
  skip = "Install litesvm@1.6.4 and @solana/kit@8.7.0 to run the rehearsal.";
}

// Restrict the fake TDX boundary to the guard and settlement modules in
// this isolated test process. Keep the signed review and all message checks.
const trust =
  "data:text/javascript," +
  encodeURIComponent(`
  export const local = {};
  export const paymentTransport = () => local.worker;
  export const paymentTrust = () => local.trust;
`);
const { local } = await import(trust);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (
      id === "./payment-trust.js" &&
      /\/capsules\/(payment|usdc)-(guard|settlement)\.js$/.test(context.parentURL)
    )
      return { shortCircuit: true, url: trust };
    return next(id, context);
  },
});
const { reviewMainnetPayment } = await import("qavvi-agent-kit/solana/payment");
const { reviewMainnetUsdcPayment, usdcMint } = await import("qavvi-agent-kit/solana/usdc");
const { openPaymentOrderStore } = await import("qavvi-agent-kit/solana/order-store");
hooks.deregister();

const units = 1_000_000n;
const fee = 5000;
const system = "11111111111111111111111111111111";
const base64 = (bytes) => Buffer.from(bytes).toString("base64");

function fund(vm, { asset, sender, recipient }) {
  function put(address, data, programAddress = TOKEN_PROGRAM_ID) {
    const space = BigInt(data.length);
    const lamports = space ? vm.minimumBalanceForRentExemption(space) : 3_000_000n;
    vm.setAccount({ address, data, lamports, programAddress, space, executable: false });
  }
  put(sender, Buffer.alloc(0), system);
  if (asset === "SOL") {
    put(recipient, Buffer.alloc(0), system);
    return [];
  }
  // A six-decimal SPL mint and two existing token accounts, local to the VM.
  const mint = Buffer.alloc(82);
  mint.writeBigUInt64LE(1_875_000n, 36);
  mint[44] = 6;
  mint[45] = 1;
  put(usdcMint, mint);
  return [sender, recipient].map((owner) => {
    const address = associatedTokenAddress(owner, usdcMint);
    const data = Buffer.alloc(165);
    data.set(bs58.decode(usdcMint));
    data.set(bs58.decode(owner), 32);
    data.writeBigUInt64LE(owner === sender ? 1_750_000n : 125_000n, 64);
    data[108] = 1;
    put(address, data);
    return address;
  });
}

// Derive RPC balances in signed account order from VM state, never from
// order terms. The v0 orders use no address lookups.
function snapshot(vm, keys, atas) {
  return {
    balances: keys.map((key) => {
      const value = vm.getBalance(key);
      assert.equal(typeof value, "bigint");
      return Number(value);
    }),
    tokenBalances: atas.map((address) => {
      const { data, programAddress: programId } = vm.getAccount(address);
      const mint = bs58.encode(data.subarray(0, 32));
      const amount = Buffer.from(data).readBigUInt64LE(64).toString();
      return {
        accountIndex: keys.indexOf(address),
        programId,
        mint,
        owner: bs58.encode(data.subarray(32, 64)),
        uiTokenAmount: { amount, decimals: vm.getAccount(mint).data[44] },
      };
    }),
  };
}

function merchant(path, order, create = true) {
  const store = openPaymentOrderStore({ path, create });
  const origin = "https://shop.example";
  const session = {
    subject: "customer",
    csrf: randomBytes(32).toString("hex"),
    expiresAt: Date.now() + 60_000,
  };
  const handle = createMerchantHandler({
    store,
    origin,
    sessionFor: (cookie) => (cookie === "session=shop" ? session : null),
    orderFor: ({ id, subject }) =>
      id === "view-1" && subject === session.subject ? { id, subject, ...order } : null,
  });
  async function post(action, payload = {}, expected = 200) {
    const response = await handle(
      new Request(origin + "/payments/" + action, {
        method: "POST",
        headers: {
          origin,
          cookie: "session=shop",
          "x-csrf-token": session.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "view-1", ...payload }),
      }),
    );
    assert.equal(response.status, expected, action);
    return response.json();
  }
  return { post, close: store.close };
}

for (const asset of ["SOL", "USDC"]) {
  test(
    "Merchant " + asset + " checkout from local approval to VM settlement and replay",
    { skip },
    async (t) => {
      const { LiteSVM, FailedTransactionMetadata } = load("litesvm");
      const { getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder } =
        load("@solana/kit");
      const vm = new LiteSVM().withBlockhashCheck(true).withSigverify(true);
      vm.warpToSlot(1n);
      const slot = () => Number(vm.getClock().slot);
      const bank = (value) => ({ context: { slot: slot() }, value });
      const valid = (hash) => bank(hash === vm.latestBlockhash());
      const decode = (bytes) => {
        const tx = getTransactionDecoder().decode(bytes);
        assert.ok(Buffer.from(getTransactionEncoder().encode(tx)).equals(bytes));
        return tx;
      };

      // Mainnet genesis selects the SDK's review profile only. This stub
      // handles all reads and never sends a request to the public endpoint.
      let signature,
        record = null;
      t.mock.method(globalThis, "fetch", (endpoint, init) => {
        assert.equal(endpoint, "https://api.mainnet.solana.com");
        const { jsonrpc, id, method, params } = JSON.parse(init.body);
        let result;
        if (method === "getGenesisHash") result = mainnetGenesis;
        else if (method === "getLatestBlockhash")
          result = bank({ blockhash: vm.latestBlockhash() });
        else {
          assert.equal(method, "getTransaction");
          assert.deepEqual(params, [
            signature,
            { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 },
          ]);
          result = record;
        }
        return Response.json({ jsonrpc, id, result });
      });

      local.worker = await createSolanaWorker({
        walletPolicy: true,
        seed: randomBytes(32),
        attest: (bytes) => bytes,
      });
      t.after(() => local.worker.close());
      local.trust = {
        workerPin: local.worker.fingerprint,
        verifyHardware: ({ quote, reportData }) => Buffer.from(quote).equals(reportData),
      };
      const secret = randomBytes(32);
      t.after(() => secret.fill(0));
      const publicKey = ed25519.getPublicKey(secret);
      const sender = bs58.encode(publicKey);
      const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
      const valueKey = asset === "SOL" ? "lamports" : "amount";
      const order = {
        asset,
        sender,
        recipient,
        [valueKey]: String(units),
        maxFeeLamports: String(fee),
      };
      const atas = fund(vm, order);
      const dir = mkdtempSync(join(realpathSync(tmpdir()), "merchant-vm-"));
      let shop;
      t.after(() => {
        shop?.close();
        rmSync(dir, { recursive: true, force: true });
      });
      const path = join(dir, "orders.sqlite");
      shop = merchant(path, order);
      const { post } = shop;
      const { payment, maxFeeLamports, firstSlot } = await post("create", {}, 201);
      const message = new Uint8Array(Buffer.from(payment.message, "base64"));
      const review = asset === "SOL" ? reviewMainnetPayment : reviewMainnetUsdcPayment;
      const guard = await review({ ...payment, message });
      const unsigned = Buffer.concat([Buffer.of(1), Buffer.alloc(64), message]);
      const chains = ["solana:mainnet"];
      const feature = "solana:signTransaction";
      const account = { address: sender, publicKey, chains, features: [feature] };
      let simulations = 0,
        consumed = false,
        signed = false;
      const wire = await guard.sign({
        account,
        wallet: {
          version: "1.0.0",
          accounts: [account],
          chains,
          features: {
            [feature]: {
              version: "1.0.0",
              supportedTransactionVersions: [0],
              signTransaction({ transaction, account: selected, chain }) {
                assert.ok(consumed && !signed && simulations === 2);
                assert.ok(
                  selected === account && chain === chains[0] && unsigned.equals(transaction),
                );
                signed = true;
                const signedTransaction = transaction.slice();
                signedTransaction.set(ed25519.sign(message, secret), 1);
                return [{ signedTransaction }];
              },
            },
          },
        },
        connection: {
          getGenesisHash: () => mainnetGenesis,
          isBlockhashValid: valid,
          getMultipleAccountsInfoAndContext(keys, commitment) {
            assert.equal(commitment, "confirmed");
            return bank(
              keys.map((key) => {
                const { data, programAddress: owner, executable } = vm.getAccount(key.toBase58());
                return { data, owner, executable };
              }),
            );
          },
        },
        preflight: {
          maxFeeLamports,
          allowDisclosure: (proof, details) => proof.hardwareVerified && details.simulate,
          rpc(method, [first]) {
            if (method === "getGenesisHash") return mainnetGenesis;
            if (method === "isBlockhashValid") return valid(first);
            if (method === "getFeeForMessage") {
              assert.ok(first === base64(message));
              return bank(fee);
            }
            assert.equal(method, "simulateTransaction");
            assert.ok(first === base64(unsigned));
            // Only unsigned previews disable signature checks.
            let preview;
            try {
              preview = vm.withSigverify(false).simulateTransaction(decode(unsigned));
            } finally {
              vm.withSigverify(true);
            }
            assert.ok(!(preview instanceof FailedTransactionMetadata));
            simulations++;
            return bank({
              err: null,
              unitsConsumed: Number(preview.meta().computeUnitsConsumed()),
            });
          },
        },
        confirm({ transfer, hardwareVerified, preflight }) {
          return (
            hardwareVerified &&
            preflight.simulated &&
            preflight.feeLamports === String(fee) &&
            transfer.sender === sender &&
            transfer.recipient === recipient &&
            transfer[valueKey] === String(units) &&
            transfer.recentBlockhash === vm.latestBlockhash()
          );
        },
        async consume(challenge, expiresAt) {
          assert.equal(challenge, payment.challenge);
          const result = await post("consume", { challenge, expiresAt });
          consumed = result.consumed;
          return consumed;
        },
      });
      secret.fill(0);
      assert.ok(signed && Buffer.from(wire.subarray(65)).equals(message));
      assert.equal((await post("status")).state, "pending");

      vm.warpToSlot(2n);
      assert.equal(slot(), firstSlot);
      const { staticAccounts: keys, version } =
        getCompiledTransactionMessageDecoder().decode(message);
      assert.equal(version, 0);
      const before = snapshot(vm, keys, atas);
      const executed = vm.sendTransaction(decode(wire));
      assert.ok(!(executed instanceof FailedTransactionMetadata));
      assert.ok(Buffer.from(executed.signature()).equals(wire.subarray(1, 65)));
      const after = snapshot(vm, keys, atas);
      const actualFee =
        before.balances[0] - after.balances[0] - (asset === "SOL" ? Number(units) : 0);
      assert.equal(actualFee, fee);
      if (asset === "SOL") assert.equal(after.balances[1] - before.balances[1], Number(units));
      else {
        assert.deepEqual(
          after.tokenBalances.map(
            (row, i) =>
              BigInt(row.uiTokenAmount.amount) -
              BigInt(before.tokenBalances[i].uiTokenAmount.amount),
          ),
          [-units, units],
        );
      }

      signature = bs58.encode(executed.signature());
      const evidence = { review: guard.review, signature };
      assert.equal((await post("claim", evidence, 202)).error, "not_finalized");
      const correct = {
        slot: slot(),
        version,
        transaction: [base64(wire), "base64"],
        meta: {
          err: null,
          fee: actualFee,
          preBalances: before.balances,
          postBalances: after.balances,
          preTokenBalances: before.tokenBalances,
          postTokenBalances: after.tokenBalances,
          loadedAddresses: { writable: [], readonly: [] },
          innerInstructions: [],
        },
      };
      record = structuredClone(correct);
      if (asset === "SOL") record.meta.postBalances[1]--;
      else record.meta.postTokenBalances[1].uiTokenAmount.amount = "1";
      assert.equal((await post("claim", evidence, 409)).error, "check_status");
      assert.equal((await post("status")).state, "pending");
      record = correct;
      // A valid execution record alone must never authorize a credit.
      const { verifyHardware } = local.trust;
      local.trust.verifyHardware = () => false;
      assert.equal((await post("claim", evidence, 409)).error, "check_status");
      local.trust.verifyHardware = verifyHardware;
      const matched = await post("reconcile", evidence);
      assert.ok(matched.matched && matched.authorizesCredit === false);
      assert.equal((await post("status")).state, "pending");
      const paid = await post("claim", evidence);
      assert.equal(paid.state, "paid");
      assert.equal(paid.asset, asset);
      assert.equal(paid.signature, signature);
      assert.equal(paid.slot, slot());
      assert.equal(paid.fee, actualFee);
      shop.close();
      shop = merchant(path, order, false);
      assert.equal((await shop.post("claim", evidence, 409)).error, "check_status");
      assert.deepEqual(await shop.post("receipt"), paid);
    },
  );
}
