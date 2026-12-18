import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import bs58 from "bs58";
import { createIdentity, openIdentity } from "../cli/vault-identity.mjs";
import { readAttempt } from "../cli/vault-journal.mjs";
import {
  release,
  submitPilotStep,
  swapRecord,
  verifyStep,
} from "../cli/vault-run.mjs";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import { mainnetPool } from "../src/capsules/mainnet-quote.js";
import {
  pilotProgram,
  usdc,
  wsol,
} from "../src/capsules/vault-instructions.js";
import { inspectVaultTransaction } from "../src/capsules/vault-settlement.js";

// Exercise the real sealed signer with an ephemeral identity and a mock bank.
let root, identity;
before(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "qavvi-simulated-")));
  const file = join(root, "operator.sealed");
  const pass = randomBytes(32).toString("hex");
  await createIdentity(file, pass);
  identity = await openIdentity(file, pass);
});
after(() => {
  identity?.destroy();
  if (root) rmSync(root, { recursive: true, force: true });
});
beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Network disabled in pilot tests."),
  );
});

const caps = {
  register: "58163950",
  fund: "2013950",
  swap: "5000",
  collect: "5000",
  refund: "5000",
  exit: "5000",
};
const bank = (slot, value) => ({ context: { slot }, value });
function pilot(step = "swap", dir = mkdtempSync(join(root, "journal-"))) {
  const state = {
    status: "ready",
    nonce: "0",
    slot: 1000,
    payerLamports: "100000000",
    vaultLamports: "56650000",
    source: "500000",
    destination: "0",
    payerUsdc: "41",
    payerWsol: "0",
    ...{
      register: {
        status: "absent",
        nonce: null,
        vaultLamports: "0",
        source: null,
        destination: null,
        payerWsol: null,
        payerUsdc: null,
      },
      fund: { source: "0", destination: "0", payerWsol: null },
      collect: { nonce: "1", source: "0", destination: "28142" },
      exit: { nonce: "2", source: "0", payerUsdc: "28183" },
    }[step],
  };
  const quote = {
    slot: 1001,
    expiresAt: Date.now() + 50000,
    amountIn: "500000",
    slippageBps: 50,
    expectedAmountOut: "28142",
    minimumAmountOut: "28002",
    pool: mainnetPool,
  };
  const calls = [];
  const record = () => readAttempt(dir, step);
  const blockhash = bs58.encode(randomBytes(32));
  const h = {
    state,
    quote,
    calls,
    record,
    now: 1003,
    fee: 5000,
    simulation: bank(1004, { err: null, unitsConsumed: 300000 }),
  };
  const input = {
    step,
    dir,
    authority: null,
    deploymentSlot: 900,
    maxDebitLamports: caps[step],
    minimumUsdc: step === "swap" ? "28003" : null,
    signer: {
      publicKey: identity.publicKey,
      feePayer: identity.feePayer,
      signApproval(digest) {
        calls.push("signApproval");
        assert.equal(
          Buffer.from(digest).toString("hex"),
          h.review.approvalDigest,
        );
        return identity.signApproval(digest);
      },
      signFee(message) {
        calls.push("signFee");
        const preview = Buffer.from(message);
        if (h.review.approvalDigest) preview.subarray(-2420).fill(0);
        assert.equal(h.preview, preview.toString("base64"));
        return identity.signFee(message);
      },
    },
    approve(review, id) {
      calls.push("approve");
      assert.ok(Object.isFrozen(review));
      assert.equal(
        createHash("sha256").update(JSON.stringify(review)).digest("hex"),
        id,
      );
      h.review = review;
      h.afterReview?.();
      return h.cancel ? id.slice(1) : id;
    },
  };
  const api = {
    deployment(pins) {
      calls.push("deployment");
      assert.deepEqual(pins, {
        ...release,
        deploymentSlot: 900,
        upgradeAuthority: null,
      });
      return { verified: !h.unverified, slot: 980 };
    },
    accounts({ programId, feePayer, minContextSlot }) {
      calls.push("accounts");
      assert.equal(programId, pilotProgram);
      assert.equal(feePayer, identity.feePayer);
      assert.ok(minContextSlot >= 980);
      return { ...state };
    },
    rent() {
      return { vaultLamports: "56650000", tokenAccountLamports: "754475" };
    },
    market({ minContextSlot }) {
      calls.push("market");
      assert.ok(minContextSlot >= 1000);
      if (h.marketChanged) throw Error("Raydium CPMM bytecode hash mismatch.");
      return { slot: 1000 };
    },
    quote(request) {
      calls.push("quote");
      assert.deepEqual(request, { amountIn: "500000", slippageBps: 50 });
      return { ...quote };
    },
    settlement(expected) {
      calls.push("settlement");
      return {
        ...inspectVaultTransaction(expected),
        finalized: true,
        amountOut: "28142",
      };
    },
    rpc(method, params) {
      calls.push(method);
      switch (method) {
        case "getMinimumBalanceForRentExemption":
          assert.deepEqual(params, [0, { commitment: "finalized" }]);
          return 329600;
        case "getLatestBlockhash":
          return bank(1002, { blockhash });
        case "getSlot":
          return h.now;
        case "getFeeForMessage":
          h.preview = params[0];
          return bank(h.now, h.fee);
        case "simulateTransaction": {
          // readAttempt also independently validates the fee payer signature.
          const saved = record();
          assert.ok(saved);
          assert.equal(saved.signedTransaction, params[0]);
          assert.deepEqual(params[1], {
            encoding: "base64",
            sigVerify: true,
            replaceRecentBlockhash: false,
            commitment: "confirmed",
            minContextSlot: h.now,
          });
          h.simulated = params[0];
          return h.simulation;
        }
        case "sendTransaction":
          assert.equal(params[0], h.simulated);
          assert.deepEqual(params[1], {
            encoding: "base64",
            preflightCommitment: "confirmed",
            skipPreflight: false,
            maxRetries: 0,
            minContextSlot: h.simulation.context.slot,
          });
          if (h.ambiguous) throw Error("Connection dropped.");
          return record().signature;
        case "getGenesisHash":
          return h.genesis ?? mainnetGenesis;
        case "getTransaction":
          assert.deepEqual(params, [
            record().signature,
            {
              commitment: "finalized",
              encoding: "base64",
              maxSupportedTransactionVersion: 1,
            },
          ]);
          return h.receipt;
        default:
          assert.fail("Unexpected RPC method " + method);
      }
    },
  };
  return Object.assign(h, {
    input,
    api,
    submit: () => submitPilotStep(input, api),
  });
}

test("register, fund, swap, collect and retire under one disposable identity and journal", async () => {
  const dir = mkdtempSync(join(root, "pilot-"));
  for (const step of ["register", "fund", "swap", "collect", "exit"]) {
    const h = pilot(step, dir);
    const result = await h.submit();
    const saved = h.record(),
      review = h.review;
    assert.deepEqual(result, {
      step,
      signature: saved.signature,
      finalized: false,
    });
    assert.equal(review.network, "mainnet-beta");
    assert.equal(review.step, step);
    assert.equal(review.feePayer, identity.feePayer);
    assert.equal(review.programId, pilotProgram);
    assert.equal(review.maximumPayerDebitLamports, caps[step]);
    assert.equal(review.nonce, h.state.nonce);
    const approval = !["register", "fund"].includes(step);
    assert.equal(Boolean(review.approvalDigest), approval);
    assert.deepEqual(h.calls.slice(h.calls.indexOf("approve")), [
      "approve",
      "deployment",
      "accounts",
      ...(step === "swap" ? ["market"] : []),
      "getSlot",
      ...(approval ? ["signApproval"] : []),
      "getFeeForMessage",
      "signFee",
      "simulateTransaction",
      "sendTransaction",
    ]);
    if (step === "fund") assert.equal(review.lamportsToWrap, "500000");
    if (step === "collect") {
      assert.equal(review.withdrawMint, usdc);
      assert.equal(review.amountRaw, "28142");
      assert.equal(review.returnTo, identity.feePayer);
    }
    if (step === "exit") {
      assert.equal(review.rentRecipient, identity.feePayer);
      assert.equal(review.irreversible, true);
    }
    if (step === "swap") {
      const offline = inspectVaultTransaction(swapRecord(saved));
      assert.equal(offline.digest, review.approvalDigest);
      assert.equal(offline.validUntilSlot, 1122);
      assert.equal(offline.pool, mainnetPool);
      assert.equal(offline.amountIn, "500000");
      assert.equal(offline.minimumAmountOut, "28003");
      assert.equal(offline.finalized, undefined);
      const altered = swapRecord(saved);
      altered.minimumAmountOut = "28000";
      assert.throws(() => inspectVaultTransaction(altered));
      assert.deepEqual(await verifyStep(saved, h.api), {
        ...offline,
        finalized: true,
        amountOut: "28142",
      });
    } else {
      h.receipt = {
        slot: 1020,
        version: 1,
        transaction: [saved.signedTransaction, "base64"],
        meta: { err: null, fee: 5000 },
      };
      assert.deepEqual(await verifyStep(saved, h.api), {
        step,
        signature: saved.signature,
        finalized: true,
        fee: 5000,
        slot: 1020,
      });
    }
    const before = h.calls.length;
    await assert.rejects(h.submit(), /already exists/);
    assert.equal(h.calls.length, before);
  }
});

test("a registered but unfunded vault can retire without creating payer token accounts", async () => {
  const h = pilot("exit");
  Object.assign(h.state, { nonce: "0", payerUsdc: null, payerWsol: null });
  await h.submit();
  assert.equal(h.review.rentRecipient, identity.feePayer);
  assert.equal(h.review.irreversible, true);
  assert.equal(h.review.maximumPayerDebitLamports, "5000");
});

test("the refund path returns all wrapped SOL to the payer", async () => {
  const h = pilot("refund");
  await h.submit();
  assert.equal(h.review.withdrawMint, wsol);
  assert.equal(h.review.amountRaw, "500000");
  assert.equal(h.review.returnTo, identity.feePayer);
});

test("the stricter market floor is enforced when the operator floor is lower", async () => {
  const h = pilot();
  h.input.minimumUsdc = "27999";
  await h.submit();
  assert.equal(h.review.minimumUsdcRaw, "28002");
  assert.equal(
    inspectVaultTransaction(swapRecord(h.record())).minimumAmountOut,
    "28002",
  );
});

test("invalid or insufficient caps and invalid initial states cannot reach review", async () => {
  for (const step of Object.keys(caps)) {
    const h = pilot(step);
    for (const cap of [
      "0",
      "-1",
      5000,
      "18446744073709551616",
      String(BigInt(caps[step]) - 1n),
    ]) {
      h.input.maxDebitLamports = cap;
      await assert.rejects(h.submit(), /budget|positive decimal/);
    }
    assert.ok(!h.calls.includes("approve"));
    assert.equal(h.record(), null);
  }
  for (const [step, changes, error] of [
    ["swap", { payerLamports: "4999" }, /budget/],
    ["register", { payerLamports: "60522499" }, /budget/],
    ["fund", { payerLamports: "2358549" }, /budget/],
    ["fund", { source: null }, /Missing vault/],
    ["swap", { payerLamports: "344599" }, /budget/],
    ["exit", { payerLamports: "334599" }, /budget/],
    ["swap", { nonce: "1" }, /pre-swap/],
    ["swap", { source: "500001" }, /pre-swap/],
    ["fund", { destination: "1" }, /empty/],
    ["collect", { destination: "0" }, /Nothing/],
    ["exit", { source: "1" }, /zero/],
  ]) {
    const h = pilot(step);
    Object.assign(h.state, changes);
    await assert.rejects(h.submit(), error);
    assert.ok(!h.calls.includes("approve"));
  }
  for (const minimum of ["0", "1.5", "28143"]) {
    const h = pilot();
    h.input.minimumUsdc = minimum;
    await assert.rejects(h.submit(), /positive decimal|below your minimum/);
    assert.ok(!h.calls.includes("approve"));
  }
});

test("cancellation, late review, changed deployment or balances stop both signatures", async () => {
  for (const [override, error] of [
    [{ cancel: true }, /cancelled/],
    [{ now: 1078 }, /expired/],
    [{ now: 1001 }, /expired/],
    [{ unverified: true }, /Deployment changed/],
    [{ marketChanged: true }, /bytecode hash mismatch/],
    ...[
      "nonce",
      "source",
      "destination",
      "payerWsol",
      "payerUsdc",
      "payerLamports",
      "vaultLamports",
    ].map((field) => [{ state: { [field]: "9" } }, /payer changed/]),
  ]) {
    const h = pilot();
    h.afterReview = () =>
      override.state
        ? Object.assign(h.state, override.state)
        : Object.assign(h, override);
    await assert.rejects(h.submit(), error);
    assert.ok(h.calls.includes("approve"));
    assert.ok(
      !h.calls.includes("signApproval") && !h.calls.includes("signFee"),
    );
    assert.equal(h.record(), null);
  }
});

test("a quote expiring during human review cannot authorize a swap, even in the same bank", async (t) => {
  const h = pilot();
  h.afterReview = () => t.mock.method(Date, "now", () => h.quote.expiresAt);
  await assert.rejects(h.submit(), /Approval expired/);
  assert.ok(!h.calls.includes("signApproval") && !h.calls.includes("signFee"));
  assert.equal(h.record(), null);
});

test("fee requests hide ML-DSA signatures and a changed fee stops before payer signing", async () => {
  const h = pilot();
  h.fee = 5001;
  await assert.rejects(h.submit(), /Unexpected fee/);
  assert.ok(
    Buffer.from(h.preview, "base64").subarray(-2420).equals(Buffer.alloc(2420)),
  );
  assert.ok(!h.calls.includes("signFee"));
  assert.equal(h.record(), null);
});

test("a failed or late simulation keeps the recorded wire and never sends", async () => {
  for (const simulation of [
    bank(1004, { err: "InstructionError", unitsConsumed: 1 }),
    bank(1004, { err: null, unitsConsumed: 0 }),
    bank(1103, { err: null, unitsConsumed: 100 }),
  ]) {
    const h = pilot();
    h.simulation = simulation;
    await assert.rejects(h.submit(), /Simulation failed/);
    assert.equal(h.record().signedTransaction, h.simulated);
    await assert.rejects(h.submit(), /already exists/);
    assert.ok(!h.calls.includes("sendTransaction"));
  }
});

test("an ambiguous send and concurrent attempts cannot cause a second transmission", async () => {
  const h = pilot();
  h.ambiguous = true;
  await assert.rejects(h.submit(), /Connection dropped/);
  await assert.rejects(h.submit(), /already exists/);
  assert.equal(h.calls.filter((c) => c === "sendTransaction").length, 1);
  const a = pilot(),
    b = pilot("swap", a.input.dir);
  const results = await Promise.allSettled([a.submit(), b.submit()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const loser = results.find((r) => r.status === "rejected");
  assert.equal(loser.reason.code, "EEXIST");
  for (const method of ["simulateTransaction", "sendTransaction"])
    assert.equal(
      [...a.calls, ...b.calls].filter((c) => c === method).length,
      1,
    );
});

test("a valid payer signature cannot be relabeled as another pilot action", async () => {
  for (const [step, other] of [
    ["register", "fund"],
    ["fund", "register"],
    ["collect", "refund"],
    ["refund", "collect"],
    ["exit", "refund"],
  ]) {
    const h = pilot(step);
    await h.submit();
    const saved = h.record();
    h.receipt = {
      slot: 1020,
      version: 1,
      transaction: [saved.signedTransaction, "base64"],
      meta: { fee: 5000, err: null },
    };
    assert.equal((await verifyStep(saved, h.api)).step, step);
    const count = h.calls.length;
    await assert.rejects(verifyStep({ ...saved, step: other }, h.api));
    await assert.rejects(
      verifyStep(
        { ...saved, publicKey: Buffer.alloc(1312).toString("base64") },
        h.api,
      ),
    );
    assert.equal(h.calls.length, count);
  }
});

test("non-swap finality requires the network, exact wire, fee and successful execution", async () => {
  const h = pilot("fund");
  await h.submit();
  const saved = h.record();
  const verify = () => verifyStep(saved, h.api);
  h.genesis = "wrong";
  await assert.rejects(verify(), /Wrong network/);
  h.genesis = mainnetGenesis;
  h.receipt = null;
  await assert.rejects(verify(), { code: "QAVVI_NOT_FINALIZED" });
  const valid = {
    slot: 1020,
    version: 1,
    transaction: [saved.signedTransaction, "base64"],
    meta: { fee: 5000, err: null },
  };
  for (const override of [
    { version: 0 },
    { slot: 0 },
    { transaction: ["", "base64"] },
    { meta: { err: "failed", fee: 5000 } },
    { meta: { err: null, fee: 5001 } },
  ]) {
    h.receipt = { ...valid, ...override };
    await assert.rejects(verify(), /did not match/);
  }
});
