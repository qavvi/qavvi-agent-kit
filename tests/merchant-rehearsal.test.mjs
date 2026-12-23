// Browser client in Node with in-process Web Requests, a temporary SQLite ledger,
// simulated hardware evidence and RPC, real wallet signatures and VM execution.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  associatedTokenAddress,
  createSolanaWorker,
  createTransferMessage,
} from "qavvi-agent-kit/solana";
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

// Restrict the fake TDX boundary to guard, recovery and settlement modules in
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
      /\/capsules\/(payment|usdc)-(guard|recovery|settlement)\.js$/.test(context.parentURL)
    )
      return { shortCircuit: true, url: trust };
    return next(id, context);
  },
});
const { createMerchantClient } = await import("../examples/solana/merchant/client.mjs");
const { createPaymentRecovery } = await import("qavvi-agent-kit/solana/payment");
const { createMainnetUsdcPayment, createUsdcPaymentRecovery, usdcMint } =
  await import("qavvi-agent-kit/solana/usdc");
const { openPaymentOrderStore } = await import("qavvi-agent-kit/solana/order-store");
hooks.deregister();

const units = 1_000_000n;
const fee = 5000;
const origin = "https://shop.example";
const orderId = "view-1";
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
  const cookie = "session=" + randomBytes(32).toString("hex");
  const session = {
    subject: "customer",
    csrf: randomBytes(32).toString("hex"),
    expiresAt: Date.now() + 600_000,
  };
  const handle = createMerchantHandler({
    store,
    origin,
    sessionFor: (value) => (value === cookie ? session : null),
    orderFor: ({ id, subject }) =>
      id === orderId && subject === session.subject ? { id, subject, ...order } : null,
  });
  function request(url, init) {
    const headers = new Headers(init.headers);
    // The browser supplies these two headers. The client must set its own CSRF token.
    assert(!headers.has("cookie") && !headers.has("origin"));
    headers.set("cookie", cookie);
    headers.set("origin", origin);
    return handle(new Request(url, { ...init, headers }));
  }
  return { request, csrf: session.csrf, close: store.close };
}

for (const [asset, late] of [
  ["SOL", false],
  ["USDC", false],
  ["SOL", true],
]) {
  test(
    late
      ? "Merchant client stops before wallet signing on a late reservation acknowledgement"
      : "Merchant " + asset + " client from local approval to VM settlement and replay",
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

      // Reject even attempted network use, including errors swallowed by the
      // caller. All signed execution must happen inside the VM below.
      let unexpected = 0;
      function forbidden() {
        unexpected++;
        throw Error("Unexpected network request or transaction submission");
      }
      t.mock.method(Socket.prototype, "connect", forbidden);
      const location = Object.getOwnPropertyDescriptor(globalThis, "location");
      Object.defineProperty(globalThis, "location", { configurable: true, value: { origin } });
      t.after(() => {
        if (location) Object.defineProperty(globalThis, "location", location);
        else delete globalThis.location;
        assert.equal(unexpected, 0);
      });

      // Mainnet genesis selects the SDK's review profile only. Forward local
      // checkout requests to the handler and serve the RPC reads from the VM.
      const requests = [];
      let shop,
        signature,
        consumed,
        sharing,
        dropClaim = false,
        record = null;
      t.mock.method(globalThis, "fetch", async (endpoint, init) => {
        const url = new URL(endpoint, origin);
        if (url.origin === origin) {
          const action = url.pathname.split("/").pop();
          if (!["create", "consume", "status", "recovery", "claim", "reconcile", "receipt"].includes(action))
            forbidden();
          assert.equal(url.href, origin + "/payments/" + action);
          assert.equal(init.credentials, "same-origin");
          assert.equal(init.redirect, "error");
          const body = JSON.parse(init.body);
          if (action === "claim" || action === "reconcile") {
            if (sharing !== action) forbidden();
            sharing = undefined;
            assert.equal(body.signature, signature);
          } else if (action !== "consume") {
            assert.deepEqual(body, { id: orderId });
          }
          const response = await shop.request(url, init);
          requests.push([action, response.status]);
          if (action === "consume" && response.ok) {
            consumed = body;
            // Advance only after a successful commit, before the browser sees it.
            if (late) t.mock.method(Date, "now", () => body.expiresAt);
          }
          if (action === "claim" && response.ok && dropClaim) {
            dropClaim = false;
            await response.body.cancel();
            throw Error("Lost response after commit");
          }
          return response;
        }
        if (url.href !== "https://api.mainnet.solana.com/") forbidden();
        const { jsonrpc, id, method, params } = JSON.parse(init.body);
        let result;
        if (method === "getGenesisHash") result = mainnetGenesis;
        else if (method === "getLatestBlockhash")
          result = bank({ blockhash: vm.latestBlockhash() });
        else {
          if (method !== "getTransaction") forbidden();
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
      t.after(() => {
        shop?.close();
        rmSync(dir, { recursive: true, force: true });
      });
      const path = join(dir, "orders.sqlite");
      shop = merchant(path, order);
      const checkout = (current) =>
        createMerchantClient({
          expected: { id: orderId, ...order },
          csrf: current.csrf,
          isCurrent: () => current === shop,
        });
      const client = checkout(shop);
      // Construct the expected wire independently of the merchant's response.
      const terms = { sender, recipient, recentBlockhash: vm.latestBlockhash() };
      const message =
        asset === "SOL"
          ? createTransferMessage({ ...terms, lamports: String(units), format: "v0" })
          : createMainnetUsdcPayment({ ...terms, amount: String(units) });
      const unsigned = Buffer.concat([Buffer.of(1), Buffer.alloc(64), message]);
      const chains = ["solana:mainnet"];
      const feature = "solana:signTransaction";
      const account = { address: sender, publicKey, chains, features: [feature] };
      const expectedRequests = [
        ["create", 201],
        ["consume", 200],
        ["status", 200],
      ];
      const stopped = { code: "CHECK_STATUS" };
      let simulations = 0,
        signed = false;
      const options = {
        account,
        wallet: {
          version: "1.0.0",
          accounts: [account],
          chains,
          features: {
            "solana:signAndSendTransaction": {
              version: "1.0.0",
              signAndSendTransaction: forbidden,
            },
            [feature]: {
              version: "1.0.0",
              supportedTransactionVersions: [0],
              signTransaction({ transaction, account: selected, chain }) {
                if (late || signed) forbidden();
                assert.ok(consumed && simulations === 2);
                assert.deepEqual(requests, expectedRequests);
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
          sendTransaction: forbidden,
          sendRawTransaction: forbidden,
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
          allowDisclosure: (proof, details) => proof.hardwareVerified && details.simulate,
          rpc(method, [first]) {
            if (method === "getGenesisHash") return mainnetGenesis;
            if (method === "isBlockhashValid") return valid(first);
            if (method === "getFeeForMessage") {
              assert.ok(first === base64(message));
              return bank(fee);
            }
            if (method !== "simulateTransaction") forbidden();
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
      };
      if (late) {
        await assert.rejects(client.sign(options), stopped);
        assert.ok(consumed && !signed);
        assert.equal((await client.status()).state, "pending");
        const count = requests.length;
        await assert.rejects(client.sign(options), stopped);
        assert.equal(requests.length, count);
        return;
      }
      const signedPayment = await client.sign(options);
      secret.fill(0);
      const { signedTransaction: wire, review } = signedPayment;
      assert.deepEqual(requests, expectedRequests);
      assert.equal(review.challenge, consumed.challenge);
      assert.equal(review.capsule.evidence.receipt.expiresAt, consumed.expiresAt);
      assert.ok(signed && Buffer.from(wire.subarray(65)).equals(message));
      await assert.rejects(client.sign(options), stopped);
      assert.equal(requests.length, 3);
      const { state, firstSlot } = await client.status();
      assert.equal(state, "pending");

      const seal = asset === "SOL" ? createPaymentRecovery : createUsdcPaymentRecovery;
      const passphrase = randomBytes(32).toString("hex");
      const archive = await seal({ signedTransaction: wire, review, passphrase });
      const recovery = { archive: structuredClone(archive), passphrase };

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
      assert.equal(signature, signedPayment.signature);
      const allowSharing = async (details) => {
        assert.equal(details.id, orderId);
        assert.equal(details.asset, asset);
        assert.equal(details.recipient, recipient);
        assert.equal(details[valueKey], String(units));
        sharing = details.action;
        return true;
      };
      const count = requests.length;
      await assert.rejects(
        client.claim(async () => false),
        stopped,
      );
      await assert.rejects(
        client.reconcile(async () => false),
        stopped,
      );
      assert.equal(requests.length, count);
      await assert.rejects(client.claim(allowSharing), { code: "QAVVI_NOT_FINALIZED" });
      assert.deepEqual(requests.at(-1), ["claim", 202]);
      await assert.rejects(client.receipt(signature), stopped);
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
      await assert.rejects(client.claim(allowSharing), stopped);
      assert.deepEqual(requests.at(-1), ["claim", 409]);
      assert.equal((await client.status()).state, "pending");
      record = correct;
      // A valid execution record alone must never authorize a credit.
      const { verifyHardware } = local.trust;
      local.trust.verifyHardware = () => false;
      await assert.rejects(client.claim(allowSharing), stopped);
      assert.deepEqual(requests.at(-1), ["claim", 409]);
      local.trust.verifyHardware = verifyHardware;
      const matched = await client.reconcile(allowSharing);
      assert.ok(matched.matched && matched.authorizesCredit === false);
      assert.equal((await client.status()).state, "pending");

      // A fresh client and restarted ledger must recover from encrypted
      // evidence alone. No new wallet call, RPC submission or automatic claim.
      shop.close();
      shop = merchant(path, order, false);
      const beforeResume = requests.length;
      const restored = checkout(shop);
      await assert.rejects(client.resume(recovery), stopped);
      await assert.rejects(
        checkout(shop).resume({ archive, passphrase: randomBytes(32).toString("hex") }),
        stopped,
      );
      local.trust.verifyHardware = () => false;
      await assert.rejects(checkout(shop).resume(recovery), stopped);
      local.trust.verifyHardware = verifyHardware;
      assert.equal(requests.length, beforeResume);
      const resumed = await restored.resume(recovery);
      assert.equal(resumed.state, "pending");
      assert.deepEqual(requests.slice(beforeResume), [["recovery", 200]]);
      assert.deepEqual(resumed, await restored.status());
      await assert.rejects(restored.sign(options), stopped);
      await assert.rejects(restored.resume(recovery), stopped);
      await assert.rejects(restored.claim(() => false), stopped);
      assert.equal(requests.length, beforeResume + 2);
      assert.deepEqual(await restored.reconcile(allowSharing), matched);
      assert.deepEqual(requests.slice(-2), [["recovery", 200], ["reconcile", 200]]);
      let acknowledged;
      if (asset === "USDC") {
        // A lost success response must not trigger another claim or signature.
        dropClaim = true;
        const count = requests.length;
        await assert.rejects(restored.claim(allowSharing), stopped);
        assert.deepEqual(requests.slice(count), [["recovery", 200], ["claim", 200]]);
        assert.equal(dropClaim, false);
      } else {
        acknowledged = await restored.claim(allowSharing);
      }
      assert.equal((await restored.status()).state, "paid");
      const paid = await restored.receipt(signature);
      if (acknowledged) assert.deepEqual(paid, acknowledged);
      assert.equal(paid.state, "paid");
      assert.equal(paid.asset, asset);
      assert.equal(paid.signature, signature);
      assert.equal(paid.slot, slot());
      assert.equal(paid.fee, actualFee);
      await assert.rejects(restored.claim(allowSharing), stopped);
      assert.deepEqual(requests.at(-1), ["recovery", 409]);
      await assert.rejects(checkout(shop).resume(recovery), stopped);
      assert.deepEqual(requests.at(-1), ["recovery", 409]);
      shop.close();
      shop = merchant(path, order, false);
      await assert.rejects(restored.status(), stopped);
      const fresh = checkout(shop);
      assert.equal((await fresh.status()).state, "paid");
      // Replay the original evidence directly at the restarted handler. A new
      // browser client has no claim evidence, even after reading a receipt.
      const replay = await shop.request(origin + "/payments/claim", {
        method: "POST",
        headers: { "x-csrf-token": shop.csrf, "content-type": "application/json" },
        body: JSON.stringify({ id: orderId, review, signature }),
      });
      assert.equal(replay.status, 409);
      assert.deepEqual(await replay.json(), { error: "check_status" });
      await assert.rejects(fresh.receipt(bs58.encode(randomBytes(64))), stopped);
      assert.deepEqual(await fresh.receipt(signature), paid);
      const afterRecovery = requests.length;
      await assert.rejects(fresh.claim(allowSharing), stopped);
      assert.equal(requests.length, afterRecovery);
    },
  );
}
