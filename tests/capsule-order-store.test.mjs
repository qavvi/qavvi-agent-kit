import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import { createSolanaReview } from "qavvi-agent-kit/solana/review";

// Substitute only the hardware root and public RPC. Use the actual merchant
// APIs, local signatures, independent connection locks and on-disk state.
const affected = ["payment-settlement", "usdc-settlement"].map(
  (name) => new URL(`../src/capsules/${name}.js`, import.meta.url).href,
);
const mock =
  "data:text/javascript," +
  encodeURIComponent(
    "let v; export function set(x){v=x} export function paymentTrust(){return v}",
  );
const trust = await import(mock);
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier === "./payment-trust.js" &&
      affected.includes(context.parentURL)
    )
      return { url: mock, shortCircuit: true };
    return next(specifier, context);
  },
});
const { openPaymentOrderStore: open } = await import(
  "../src/capsules/order-store.js"
);
hook.deregister();

const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const slot = 400000000;
const block = () => bs58.encode(randomBytes(32));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-orders-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "orders.sqlite") };
}

function fixture(t) {
  const { dir, path } = scratch(t);
  const connections = [];
  function connect(create = false) {
    const db = open({ path, create });
    connections.push(db);
    return db;
  }
  const db = connect(true);
  const signer = randomBytes(32);
  t.after(() => {
    signer.fill(0);
    trust.set(undefined);
    for (const c of connections) c.close();
  });
  const sender = bs58.encode(ed25519.getPublicKey(signer));
  const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
  const base = { sender, recipient, maxFeeLamports: "5000" };
  const sol = { id: "sol-1", asset: "SOL", ...base, lamports: "1000000" };
  const usdc = { id: "usdc-1", asset: "USDC", ...base, amount: "1000000" };
  const rpc = {
    genesisHash,
    block: { context: { slot }, value: { blockhash: block() } },
    record: null,
    reads: [],
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const { jsonrpc, id, method, params, ...other } = JSON.parse(init.body);
    assert.deepEqual(other, {});
    rpc.reads.push(method);
    let result;
    if (method === "getGenesisHash") {
      assert.deepEqual(params, []);
      result = rpc.genesisHash;
    } else if (method === "getLatestBlockhash") {
      assert.deepEqual(params, [{ commitment: "confirmed" }]);
      result = rpc.block;
    } else {
      assert.equal(method, "getTransaction");
      assert.deepEqual(params, [
        rpc.signature,
        {
          encoding: "base64",
          commitment: "finalized",
          maxSupportedTransactionVersion: 0,
        },
      ]);
      await rpc.beforeRead?.();
      result = rpc.record;
    }
    return Response.json({ id, jsonrpc, result });
  });

  async function evidence(order) {
    const {
      id,
      payment: { message, challenge },
      asset,
    } = order;
    const policy =
      asset === "SOL"
        ? {
            sender,
            recipient,
            genesisHash,
            maxLamports: order.payment.lamports,
          }
        : {
            kind: "spl-transfer",
            sender,
            recipient,
            genesisHash,
            mint,
            decimals: 6,
            maxAmount: order.payment.amount,
          };
    const verifyHardware = ({ quote, reportData }) =>
      Buffer.from(quote).equals(reportData);
    const seed = randomBytes(32);
    const worker = await createSolanaWorker({
      seed,
      walletPolicy: true,
      attest: (d) => d,
    });
    seed.fill(0);
    const context = {
      message,
      challenge,
      policy,
      workerPin: worker.fingerprint,
      verifyHardware,
    };
    let review;
    try {
      const proof = await reviewSolanaTransaction({
        ...context,
        transport: worker,
        walletPolicy: true,
      });
      review = await createSolanaReview({ ...context, ...proof });
    } finally {
      worker.close();
    }
    trust.set({ workerPin: worker.fingerprint, verifyHardware });
    const sig = ed25519.sign(message, signer);
    const signature = bs58.encode(sig);
    const tokenBalance = (accountIndex, owner, amount) => ({
      accountIndex,
      owner,
      mint,
      programId: token,
      uiTokenAmount: { amount, decimals: 6 },
    });
    const balances =
      asset === "SOL"
        ? { preBalances: [3000000, 0, 1], postBalances: [1995000, 1000000, 1] }
        : {
            preBalances: [3000000, 2039280, 2039280, 1, 1],
            postBalances: [2995000, 2039280, 2039280, 1, 1],
            preTokenBalances: [
              tokenBalance(1, sender, order.payment.amount),
              tokenBalance(2, recipient, "0"),
            ],
            postTokenBalances: [
              tokenBalance(1, sender, "0"),
              tokenBalance(2, recipient, order.payment.amount),
            ],
          };
    rpc.signature = signature;
    rpc.record = {
      version: 0,
      slot: order.firstSlot,
      transaction: [
        Buffer.concat([Buffer.of(1), sig, message]).toString("base64"),
        "base64",
      ],
      meta: {
        err: null,
        fee: 5000,
        ...balances,
        innerInstructions: [],
        loadedAddresses: { readonly: [], writable: [] },
      },
    };
    return { id, review: structuredClone(review), signature };
  }
  return { db, path, dir, connect, sol, usdc, rpc, evidence };
}

const approval = ({ id, signBy, payment }, evidence) => ({
  id,
  expiresAt: evidence?.review.capsule.evidence.receipt.expiresAt ?? signBy,
  challenge: payment.challenge,
});

for (const asset of ["SOL", "USDC"]) {
  test(
    asset +
      " credits the exact hardware-reviewed order once across connections and restarts",
    async (t) => {
      const { db, path, connect, sol, usdc, rpc, evidence } = fixture(t);
      assert.equal(db.status(sol.id), undefined);
      const args =
        asset === "SOL" ? sol : { ...usdc, amount: "9007199254740993" };
      const order = await db.create(args);
      assert.equal(order.payment.message.length, asset === "SOL" ? 152 : 216);
      assert.match(order.payment.challenge, /^[0-9a-f]{64}$/);
      assert.equal(order.firstSlot, slot + 1);
      assert.equal(order.lastSlot, slot + 300);
      assert.equal(order.settleBy - order.signBy, 240000);
      assert(Object.isFrozen(order.payment));
      const { payment, maxFeeLamports, ...expected } = order;
      assert.deepEqual(db.status(order.id), { ...expected, state: "open" });
      const input = await evidence(order);
      payment.message.fill(0);
      await assert.rejects(db.verifyAndClaim(input), /pending/);
      assert.deepEqual(rpc.reads, ["getGenesisHash", "getLatestBlockhash"]);
      const second = connect();
      assert.equal(second.consume(approval(order, input)), true);
      assert.equal(db.consume(approval(order)), false);
      assert.equal(db.status(order.id).state, "pending");
      const results = await Promise.allSettled([
        db.verifyAndClaim(input),
        second.verifyAndClaim(input),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      const result = results.find((r) => r.status === "fulfilled").value;
      assert.equal(result.signature, input.signature);
      assert.equal(
        result.kind,
        asset === "SOL" ? "sol-transfer" : "spl-transfer",
      );
      assert.equal(result.hardwareVerified, true);
      const final = second.status(order.id);
      assert.deepEqual(final, {
        ...expected,
        state: "paid",
        slot: order.firstSlot,
        signature: input.signature,
        creditedAt: final.creditedAt,
        fee: 5000,
      });
      assert(Object.isFrozen(final));
      db.close();
      second.close();
      const bytes = readFileSync(path);
      for (const secret of [
        payment.challenge,
        input.review.opening,
        input.review.message,
      ])
        assert(!bytes.includes(secret));
      const restarted = connect();
      assert.deepEqual(restarted.status(order.id), final);
      const slotWindow = {
        firstSlot: order.firstSlot,
        lastSlot: order.lastSlot,
      };
      assert.deepEqual(restarted.status(order.id, { ...args, slotWindow }), {
        ...final,
        termsMatched: true,
      });
      for (const changed of [
        { id: "other" },
        { sender: args.recipient, recipient: args.sender },
        { [asset === "SOL" ? "lamports" : "amount"]: "2" },
        { maxFeeLamports: "999999" },
        { slotWindow: { ...slotWindow, lastSlot: order.lastSlot - 1 } },
        { slotWindow: { ...slotWindow, firstSlot: order.firstSlot + 1 } },
      ])
        assert.throws(
          () => restarted.status(order.id, { ...args, ...changed }),
          /terms/,
        );
      assert.throws(() =>
        restarted.status(order.id, asset === "SOL" ? usdc : sol),
      );
      assert.deepEqual(restarted.status(order.id), final);
      const reads = rpc.reads.length;
      await assert.rejects(restarted.verifyAndClaim(input), /pending/);
      assert.equal(restarted.consume(approval(order)), false);
      await assert.rejects(restarted.create(args), /exists/);
      assert.equal(rpc.reads.length, reads);
    },
  );
}

test("creation enforces typed merchant terms before fetching a blockhash", async (t) => {
  const { db, sol, usdc, rpc } = fixture(t);
  for (const patch of [
    { id: "" },
    { id: "a".repeat(129) },
    { id: "a\0b" },
    { id: "abc.def" },
    { id: 1 },
    { asset: "usdc" },
    { amount: "1" },
    { sender: sol.recipient },
    { recipient: "invalid" },
    { recipient: bs58.encode(Uint8Array.of(1, ...new Uint8Array(31))) },
    { challenge: "a".repeat(64) },
    { recentBlockhash: block() },
    { message: new Uint8Array(152) },
    { slotWindow: undefined },
    { slotWindow: { firstSlot: 1, lastSlot: 301 } },
    { slotWindow: { firstSlot: slot + 2, lastSlot: slot } },
    { slotWindow: { firstSlot: slot, lastSlot: Infinity } },
    { slotWindow: { firstSlot: 0, lastSlot: 1 } },
    { rpc: globalThis.fetch },
    { workerPin: "abc" },
    { fetch: globalThis.fetch },
    { claim: () => true },
  ])
    await assert.rejects(db.create({ ...sol, ...patch }));
  for (const value of [
    0,
    "0",
    "1e2",
    "1.0",
    1n,
    "001",
    "18446744073709551616",
  ]) {
    await assert.rejects(db.create({ ...sol, lamports: value }));
    await assert.rejects(db.create({ ...usdc, amount: value }));
    await assert.rejects(db.create({ ...usdc, maxFeeLamports: value }));
  }
  for (const key of Object.keys(usdc)) {
    const input = { ...usdc };
    delete input[key];
    await assert.rejects(db.create(input));
  }
  await assert.rejects(db.create({ ...usdc, mint }));
  await assert.rejects(db.create({ ...usdc, decimals: 6 }));
  await assert.rejects(
    db.create(
      Object.defineProperty({ ...sol }, "sender", {
        get() {
          return sol.sender;
        },
      }),
    ),
  );
  assert.throws(() => db.status(null));
  assert.deepEqual(rpc.reads, []);
});

test("mainnet identity, blockhash, trusted window and immutable create snapshot", async (t) => {
  const { db, sol, rpc } = fixture(t);
  rpc.genesisHash = block();
  await assert.rejects(db.create(sol), /network/);
  assert.deepEqual(rpc.reads, ["getGenesisHash"]);
  rpc.genesisHash = genesisHash;
  rpc.block.context.slot = Number.MAX_SAFE_INTEGER;
  await assert.rejects(db.create(sol), /slot/);
  rpc.block.context.slot = slot;
  rpc.block.value.blockhash = null;
  await assert.rejects(db.create(sol));
  rpc.block.value.blockhash = block();
  await assert.rejects(
    db.create({ ...sol, slotWindow: { firstSlot: slot - 10, lastSlot: slot } }),
    /overlap/,
  );
  assert.equal(db.status(sol.id), undefined);
  const input = {
    ...sol,
    slotWindow: { firstSlot: slot - 10, lastSlot: slot + 10 },
  };
  const pending = db.create(input);
  input.id = "other";
  input.lamports = "1";
  input.slotWindow.lastSlot = slot + 200;
  const checked = await pending;
  assert.equal(checked.id, sol.id);
  assert.equal(checked.payment.lamports, sol.lamports);
  assert.equal(checked.firstSlot, slot + 1);
  assert.equal(checked.lastSlot, slot + 10);
});

test("one namespace for IDs, challenges, unsigned bytes and settled signatures", async (t) => {
  const { db, sol, usdc, path, connect, evidence } = fixture(t);
  const second = connect();
  const identical = await Promise.allSettled([
    db.create(sol),
    second.create({ ...sol, id: "other" }),
  ]);
  assert.equal(identical.filter((r) => r.status === "fulfilled").length, 1);
  const a = identical.find((r) => r.status === "fulfilled").value;
  await assert.rejects(db.create({ ...usdc, id: a.id }), /exists/);
  const b = await db.create(usdc);
  assert.notEqual(a.payment.challenge, b.payment.challenge);
  assert.equal(db.consume({ ...approval(a), id: b.id }), false);
  const input = await evidence(a);
  assert.equal(db.consume(approval(a, input)), true);
  await db.verifyAndClaim(input);
  const other = await evidence(b);
  assert.equal(db.consume(approval(b, other)), true);
  await assert.rejects(db.verifyAndClaim({ ...input, id: b.id }), /challenge/);
  const raw = new DatabaseSync(path);
  try {
    assert.throws(
      () => raw.prepare("UPDATE orders SET units='1' WHERE id=?").run(a.id),
      /immutable/,
    );
    assert.throws(
      () => raw.prepare("DELETE FROM credits WHERE id=?").run(a.id),
      /immutable/,
    );
    assert.throws(
      () =>
        raw
          .prepare("INSERT INTO credits VALUES (?,?,?,?,?)")
          .run(b.id, input.signature, b.firstSlot, 5000, Date.now()),
      /UNIQUE/,
    );
    assert.equal(raw.prepare("SELECT count(*) AS n FROM orders").get().n, 2);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM credits").get().n, 1);
  } finally {
    raw.close();
  }
  await db.verifyAndClaim(other);
  assert.equal(db.status(a.id).signature, input.signature);
  assert.equal(db.status(b.id).signature, other.signature);
});

test("a pending or interrupted mainnet lookup leaves one claimable order after restart", async (t) => {
  const { db, usdc, rpc, connect, evidence } = fixture(t);
  const order = await db.create(usdc);
  const submitted = await evidence(order);
  assert(db.consume(approval(order, submitted)));
  const published = rpc.record;
  rpc.record = null;
  await assert.rejects(db.verifyAndClaim(submitted), {
    code: "QAVVI_NOT_FINALIZED",
  });
  assert.equal(db.status(usdc.id).state, "pending");
  rpc.beforeRead = () => {
    throw Error("lost RPC connection");
  };
  await assert.rejects(db.verifyAndClaim(submitted));
  db.close();
  const afterFault = connect();
  assert.equal(afterFault.status(usdc.id).state, "pending");
  assert(!afterFault.consume(approval(order)));
  assert.equal(rpc.reads.filter((m) => m === "getTransaction").length, 2);
  rpc.beforeRead = undefined;
  rpc.record = published;
  await afterFault.verifyAndClaim(submitted);
  const reads = rpc.reads.length;
  assert.equal(connect().status(usdc.id).state, "paid");
  assert.equal(rpc.reads.length, reads);
});

test("untrusted evidence cannot override order, fee cap, release trust or claim callback", async (t) => {
  const { db, sol, rpc, evidence } = fixture(t);
  const order = await db.create(sol);
  const input = await evidence(order);
  assert(db.consume(approval(order, input)));
  const { review } = input;
  for (const patch of [
    { id: "unknown" },
    { id: "" },
    { review: undefined },
    { review: { ...review, message: "" } },
    { review: { ...review, challenge: "a".repeat(64) } },
    { review: { ...review, policy: { ...review.policy, maxLamports: "9" } } },
    { signature: bs58.encode(randomBytes(64)) },
    { expectedSignature: input.signature },
    { sender: sol.sender },
    { expectedChallenge: review.challenge },
    { claim: () => true },
    { maxFeeLamports: "5000" },
    { verifyHardware: () => true },
    { fetch: globalThis.fetch },
  ])
    await assert.rejects(db.verifyAndClaim({ ...input, ...patch }));
  assert.deepEqual(rpc.reads, ["getGenesisHash", "getLatestBlockhash"]);
  trust.set({ workerPin: "0".repeat(64), verifyHardware: () => true });
  await assert.rejects(db.verifyAndClaim(input));
  assert.equal(db.status(sol.id).state, "pending");
  assert.deepEqual(rpc.reads, ["getGenesisHash", "getLatestBlockhash"]);
});

test("only exact final execution inside the requested slot range can credit", async (t) => {
  const { db, sol, rpc, evidence } = fixture(t);
  const window = { firstSlot: slot + 2, lastSlot: slot + 3 };
  const order = await db.create({ ...sol, slotWindow: window });
  const input = await evidence(order);
  assert(db.consume(approval(order, input)));
  const correct = rpc.record;
  for (const change of [
    (r) => (r.slot = window.firstSlot - 1),
    (r) => (r.slot = window.lastSlot + 1),
    (r) => {
      r.meta.fee++;
      r.meta.postBalances[0]--;
    },
    (r) => r.meta.postBalances[1]--,
    (r) => (r.meta.err = "failed"),
    (r) => (r.transaction[0] += "="),
  ]) {
    rpc.record = structuredClone(correct);
    change(rpc.record);
    await assert.rejects(db.verifyAndClaim(input));
    assert.equal(db.status(sol.id).state, "pending");
  }
  rpc.record = correct;
  rpc.record.slot = window.lastSlot;
  const pending = db.verifyAndClaim(input);
  input.id = "other";
  input.review.message = "";
  input.signature = "";
  assert.equal((await pending).slot, window.lastSlot);
  assert.equal(db.status(sol.id).state, "paid");
});

test("signing honors both deadlines and a slow commit burns its challenge", async (t) => {
  const { db, sol, usdc } = fixture(t);
  const first = await db.create(sol);
  const other = await db.create(usdc);
  const now = Date.now();
  const request = approval(first);
  assert.throws(() => db.consume({ ...request, challenge: "z".repeat(64) }));
  assert.throws(() => db.consume({ ...request, expiresAt: now + 0.5 }));
  assert.equal(db.consume({ ...request, challenge: "0".repeat(64) }), false);
  assert.equal(db.consume({ ...request, expiresAt: now }), false);
  let reads = 0;
  t.mock.method(Date, "now", () =>
    ++reads === 1 ? now : Math.max(first.signBy, other.signBy),
  );
  assert.equal(db.consume(request), false);
  assert.equal(db.status(first.id).state, "pending");
  assert.equal(
    db.consume({ ...approval(other), expiresAt: first.signBy + 60000 }),
    false,
  );
  assert.equal(db.status(other.id).state, "expired");
});

test("the signed receipt must match the deadline consumed by the guard", async (t) => {
  const { db, usdc, rpc, evidence } = fixture(t);
  const order = await db.create(usdc);
  const input = await evidence(order);
  const request = approval(order, input);
  assert.equal(
    db.consume({ ...request, expiresAt: Date.now() + 180000 }),
    false,
  );
  assert.equal(
    db.consume({ ...request, expiresAt: request.expiresAt - 1 }),
    true,
  );
  await assert.rejects(db.verifyAndClaim(input), /signing window/);
  assert.deepEqual(rpc.reads, ["getGenesisHash", "getLatestBlockhash"]);
  assert.equal(db.status(usdc.id).state, "pending");
});

test("verification that crosses the merchant deadline requires manual reconciliation", async (t) => {
  const { db, sol, rpc, evidence, connect } = fixture(t);
  const order = await db.create(sol);
  const input = await evidence(order);
  assert(db.consume(approval(order, input)));
  rpc.beforeRead = () => t.mock.method(Date, "now", () => order.settleBy);
  await assert.rejects(db.verifyAndClaim(input), /pending/);
  const reads = rpc.reads.length;
  assert.equal(connect().status(order.id).state, "reconcile");
  await assert.rejects(db.verifyAndClaim(input), /pending/);
  assert.equal(
    db.consume({ ...approval(order), expiresAt: order.settleBy + 60000 }),
    false,
  );
  assert.equal(rpc.reads.length, reads);
});

test("SQLite lock contention never falls back to a second ledger", async (t) => {
  const { db, sol, path, connect } = fixture(t);
  const order = await db.create(sol);
  const lock = new DatabaseSync(path);
  try {
    lock.exec("BEGIN IMMEDIATE");
    assert.throws(() => db.consume(approval(order)), /locked/);
  } finally {
    lock.close();
  }
  assert.equal(db.status(sol.id).state, "open");
  assert.equal(connect().consume(approval(order)), true);
  assert.equal(db.consume(approval(order)), false);
});

test("permissions, path aliases and explicit first provisioning", (t) => {
  const { dir, path } = scratch(t);
  for (const options of [
    undefined,
    {},
    { path: ":memory:" },
    { path: "local.sqlite", create: true },
    { path, create: 1 },
    { path, create: undefined },
    { path, create: true, extra: true },
    { path },
  ])
    assert.throws(() => open(options));
  chmodSync(dir, 0o755);
  assert.throws(() => open({ path, create: true }), /private/);
  chmodSync(dir, 0o700);
  writeFileSync(path + "-journal", "ignored", { mode: 0o600 });
  assert.throws(() => open({ path, create: true }), /recovery/);
  rmSync(path + "-journal");
  const db = open({ path, create: true });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(() => open({ path, create: true }));
  db.close();
  db.close();
  assert.throws(() => db.status("test"), /closed/);
  chmodSync(path, 0o644);
  assert.throws(() => open({ path }), /Unsafe/);
  chmodSync(path, 0o600);
  symlinkSync(path, path + ".link");
  assert.throws(() => open({ path: path + ".link" }), /Unsafe/);
  linkSync(path, path + ".copy");
  assert.throws(() => open({ path }), /Unsafe/);
  rmSync(path + ".copy");
  open({ path }).close();
});

test("unrelated, empty, changed and future schemas fail closed without a migration", (t) => {
  const { path } = scratch(t);
  writeFileSync(path, "", { mode: 0o600 });
  assert.throws(() => open({ path }), /Missing/);
  const other = new DatabaseSync(path);
  other.exec("CREATE TABLE unrelated (data TEXT)");
  other.close();
  assert.throws(() => open({ path }), /Unknown/);
  rmSync(path);
  const db = open({ path, create: true });
  const raw = new DatabaseSync(path);
  try {
    raw.exec("PRAGMA user_version = 2");
    assert.throws(() => db.status("test"), /changed/);
    assert.throws(() => open({ path }), /Unknown/);
    assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 2);
    raw.exec("PRAGMA user_version = 1; DROP TRIGGER orders_no_UPDATE");
    assert.throws(() => db.status("test"), /changed/);
    assert.throws(() => open({ path }), /Unknown/);
  } finally {
    raw.close();
    db.close();
  }
});

test("a database replaced under an open connection stops the signing handoff", async (t) => {
  const { path, db, sol } = fixture(t);
  const order = await db.create(sol);
  renameSync(path, path + ".old");
  open({ path, create: true }).close();
  assert.throws(() => db.consume(approval(order)), /replaced/);
  assert.throws(() => db.status(sol.id), /replaced/);
});
for (const asset of ["SOL", "USDC"]) {
  test(
    asset +
      " delayed evidence reconciles a genuine signed match without credit or mutation",
    async (t) => {
      const { db, sol, usdc, rpc, evidence, connect, path } = fixture(t);
      const order = await db.create(asset === "SOL" ? sol : usdc);
      const input = await evidence(order);
      await assert.rejects(db.reconcile(input), /pending/);
      assert(db.consume(approval(order, input)));
      const pending = db.status(order.id);
      const saved = rpc.record;
      rpc.record = null;
      await assert.rejects(db.reconcile(input), {
        code: "QAVVI_NOT_FINALIZED",
      });
      assert.deepEqual(db.status(order.id), pending);
      rpc.beforeRead = () => {
        throw Error("provider timeout");
      };
      await assert.rejects(db.reconcile(input));
      assert.deepEqual(db.status(order.id), pending);
      assert.equal(
        rpc.reads.filter((method) => method === "getTransaction").length,
        2,
      );
      rpc.record = saved;
      rpc.beforeRead = undefined;
      db.close();
      const restarted = connect();
      const bytes = readFileSync(path);
      const reader = new DatabaseSync(path);
      // Another connection owns the write lock for the entire reconciliation.
      reader.exec("BEGIN IMMEDIATE");
      try {
        const early = await restarted.reconcile(input);
        assert.deepEqual(early.order, pending);
        assert.equal(early.authorizesCredit, false);
        t.mock.method(Date, "now", () => order.settleBy + 86_400_000);
        const late = await restarted.reconcile(input);
        assert.equal(late.authorizesCredit, false);
        assert.deepEqual(late.order, { ...pending, state: "reconcile" });
        assert.deepEqual(late.settlement, early.settlement);
        assert(
          Object.isFrozen(late) &&
            Object.isFrozen(late.order) &&
            Object.isFrozen(late.settlement),
        );
        assert.equal(late.settlement.network, "mainnet-beta");
        assert.equal(late.settlement.hardwareVerified, true);
        assert.equal(late.settlement.signature, input.signature);
        assert.equal(late.settlement.slot, order.firstSlot);
        assert.equal(
          reader.prepare("SELECT COUNT(*) AS n FROM credits").get().n,
          0,
        );
      } finally {
        reader.close();
      }
      assert.deepEqual(readFileSync(path), bytes);
      const reads = rpc.reads.length;
      await assert.rejects(restarted.verifyAndClaim(input), /pending/);
      assert(!restarted.consume(approval(order, input)));
      assert.equal(rpc.reads.length, reads);
      assert.equal(connect().status(order.id).state, "reconcile");
      assert.deepEqual(readFileSync(path), bytes);
    },
  );
}

test("late evidence still requires authentic hardware, amount, fee, challenge, slot and exact signed bytes", async (t) => {
  const { db, usdc, rpc, evidence } = fixture(t);
  const order = await db.create({
    ...usdc,
    slotWindow: { firstSlot: slot + 5, lastSlot: slot + 10 },
  });
  const input = await evidence(order);
  assert(db.consume(approval(order, input)));
  t.mock.method(Date, "now", () => order.settleBy + 1000);
  const initial = rpc.record;
  const late = db.status(order.id);
  const { review } = input;
  for (const patch of [
    { review: { ...review, challenge: "0".repeat(64) } },
    { review: { ...review, policy: { ...review.policy, maxAmount: "1" } } },
    { review: { ...review, opening: "0".repeat(64) } },
    { signature: bs58.encode(randomBytes(64)) },
    { claim: () => true },
    { trustedSlot: slot + 15 },
    { fetch: globalThis.fetch },
  ])
    await assert.rejects(db.reconcile({ ...input, ...patch }));
  assert.equal(rpc.reads.length, 2);
  for (const mutate of [
    (r) => (r.slot = order.firstSlot - 1),
    (r) => (r.slot = order.lastSlot + 1),
    (r) => {
      r.meta.fee++;
      r.meta.postBalances[0]--;
    },
    (r) => (r.meta.postTokenBalances[0].uiTokenAmount.amount = "999999"),
    (r) => (r.transaction[0] += "="),
  ]) {
    rpc.record = structuredClone(initial);
    mutate(rpc.record);
    await assert.rejects(db.reconcile(input));
    assert.deepEqual(db.status(order.id), late);
  }
  rpc.record = initial;
  trust.set({ workerPin: "0".repeat(64), verifyHardware: () => true });
  await assert.rejects(db.reconcile(input));
  assert.deepEqual(db.status(order.id), late);
});

test("an RPC-delayed reconciliation observes one concurrent credit without duplicating it", async (t) => {
  const { db, connect, path, sol, rpc, evidence } = fixture(t);
  const order = await db.create(sol);
  const input = await evidence(order);
  assert(db.consume(approval(order, input)));
  const second = connect();
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  rpc.beforeRead = async () => {
    rpc.beforeRead = undefined;
    started.resolve();
    await release.promise;
  };
  const reading = db.reconcile(input);
  await started.promise;
  const credit = await second.verifyAndClaim(input);
  const paid = second.status(sol.id);
  const bytes = readFileSync(path);
  release.resolve();
  const checked = await reading;
  assert.deepEqual(checked, {
    order: paid,
    settlement: credit,
    authorizesCredit: false,
  });
  assert.equal(paid.state, "paid");
  assert.deepEqual(await db.reconcile(input), checked);
  rpc.record.slot++;
  await assert.rejects(db.reconcile(input), /conflicts/);
  assert.deepEqual(readFileSync(path), bytes);
  await assert.rejects(db.verifyAndClaim(input), /pending/);
});

test("a read that spans settleBy reports the latest status and rejects a replaced order database", async (t) => {
  const { db, path, sol, rpc, evidence } = fixture(t);
  const order = await db.create(sol);
  const input = await evidence(order);
  assert(db.consume(approval(order, input)));
  rpc.beforeRead = () => t.mock.method(Date, "now", () => order.settleBy);
  const receipt = await db.reconcile(input);
  assert.equal(receipt.order.state, "reconcile");
  assert.equal(receipt.authorizesCredit, false);
  rpc.beforeRead = () => {
    renameSync(path, path + ".old");
    open({ path, create: true }).close();
  };
  await assert.rejects(db.reconcile(input), /replaced/);
  assert.equal(openReplacement(path), undefined);
  function openReplacement(path) {
    const other = open({ path });
    try {
      return other.status(order.id);
    } finally {
      other.close();
    }
  }
});
