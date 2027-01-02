import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import bs58 from "bs58";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  createMigrationChallenge,
  createSolMigrationApproval,
  planSolMigration,
  inspectMigrationReadiness,
  inspectSolMigrationPair,
  inspectSolMigrationSettlement,
  verifySolMigrationSettlement,
} from "../src/capsules/migration.js";
import { inspectEdgenetTransfer } from "../src/capsules/edgenet.js";
import { inspectEdgenetSettlement } from "../src/capsules/edgenet-settlement.js";
import { deriveMlDsa44Address } from "../src/capsules/typed-signers.js";
import { reviewTransfer } from "../src/capsules/transfer.js";
import sample from "../examples/solana/edgenet-ml-dsa-transfer.json" with { type: "json" };
import otherPayment from "../benchmarks/readiness-transfer.json" with { type: "json" };

const edge = "wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk";
const main = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const system = "11111111111111111111111111111111";
const bank = (slot, value) => ({ context: { slot }, value });
const account = (lamports) => ({
  data: ["", "base64"],
  owner: system,
  space: 0,
  executable: false,
  lamports,
});

function fixture() {
  const payer = ed25519.keygen(),
    dest = ml_dsa44.keygen();
  const input = {
    network: "edgenet",
    source: bs58.encode(payer.publicKey),
    destination: deriveMlDsa44Address(dest.publicKey).address,
    publicKey: dest.publicKey,
    lamports: "2000000",
    maxFeeLamports: "5000",
  };
  const { challenge, context } = createMigrationChallenge(input);
  assert.deepEqual(context, bs58.decode(input.destination));
  const proof = ml_dsa44.sign(challenge, dest.secretKey, { context });
  dest.secretKey.fill(0);
  const results = {
    getGenesisHash: edge,
    getVersion: { "solana-core": "5.0.0-alpha.2" },
    getSlot: 93,
    getMinimumBalanceForRentExemption: 890880,
    getAccountInfo: bank(94, {
      owner: "Feature111111111111111111111111111111111111",
      executable: false,
      space: 9,
      data: ["AQAAAAAAAAAA", "base64"],
    }),
    getMultipleAccounts: bank(95, [account(2895880), null]),
    getLatestBlockhash: bank(96, {
      blockhash: bs58.encode(crypto.getRandomValues(new Uint8Array(32))),
      lastValidBlockHeight: 164,
    }),
    getFeeForMessage: bank(97, 5000),
    getTransaction: null,
  };
  const calls = [];
  async function fetch(url, init) {
    const { id, method, params } = JSON.parse(init.body);
    calls.push({ url, method, params, init });
    return Response.json({ jsonrpc: "2.0", id, result: results[method] });
  }
  const options = { ...input, challenge, proof, fetch };
  return { payer, input, results, options, calls, fetch };
}

test("readiness pins both networks and never infers mainnet activation from software or a test gate", async () => {
  const { results, calls, fetch } = fixture();
  const ready = await inspectMigrationReadiness({ network: "edgenet", fetch });
  assert.equal(ready.status, "edgenet-test-only");
  assert.equal(ready.activationSlot, 0);
  assert.equal(ready.canPlan, true);
  assert.equal(
    calls.at(-1).params[0],
    "TxV2Dev111111111111111111111111111111111111",
  );
  results.getAccountInfo = bank(94, null);
  assert.equal(
    (await inspectMigrationReadiness({ network: "edgenet", fetch })).canPlan,
    false,
  );
  calls.length = 0;
  results.getGenesisHash = main;
  const blocked = await inspectMigrationReadiness({
    network: "mainnet-beta",
    fetch,
  });
  assert.equal(blocked.canPlan, false);
  assert.equal(blocked.status, "mainnet-feature-unpinned");
  assert.equal(blocked.featureId, null);
  assert.ok(
    calls.every(
      (c) =>
        c.url === "https://api.mainnet-beta.solana.com" &&
        c.method !== "getAccountInfo",
    ),
  );
});

test("migration requires a fresh proof for the independently pinned recipient, source, amount, fee and network before RPC", async () => {
  const { input, options, calls } = fixture();
  const wrong = ml_dsa44.keygen();
  const proof = ml_dsa44.sign(options.challenge, wrong.secretKey, {
    context: bs58.decode(input.destination),
  });
  wrong.secretKey.fill(0);
  for (const change of [
    { proof },
    { publicKey: wrong.publicKey },
    { proof: new Uint8Array(2420) },
    { source: bs58.encode(ed25519.keygen().publicKey) },
    { challenge: createMigrationChallenge(input).challenge },
    { network: "mainnet-beta" },
    { network: "devnet" },
    { lamports: "2000001" },
    { lamports: "-1" },
    { maxFeeLamports: "5001" },
    { destination: input.source },
    { seed: new Uint8Array(32) },
    { endpoint: "https://other.invalid" },
    { send: true },
  ])
    await assert.rejects(planSolMigration({ ...options, ...change }));
  assert.equal(calls.length, 0);
});

test("a local proof expires and cannot be refreshed by editing its time", async (t) => {
  const { options, calls } = fixture();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 301000);
  await assert.rejects(planSolMigration(options), /ownership/);
  new DataView(options.challenge.buffer).setBigUint64(
    options.challenge.length - 40,
    BigInt(now + 301000),
    true,
  );
  await assert.rejects(planSolMigration(options), /ownership/);
  assert.equal(calls.length, 0);
});

test("unsigned migration is one exact legacy SOL transfer with Ed25519 paying and rent retained", async () => {
  const { input, options, calls } = fixture();
  const plan = await planSolMigration(options);
  assert.equal(plan.sourceAfterLamports, "890880");
  assert.equal(plan.destinationAfterLamports, "2000000");
  assert.equal(plan.sourceScheme, "Ed25519");
  assert.equal(plan.destinationScheme, "ML-DSA-44");
  assert.equal(plan.destinationProofVerified, true);
  assert.equal(plan.broadcastSupported, false);
  const transfer = reviewTransfer(plan.message, {
    genesisHash: edge,
    sender: input.source,
    recipient: input.destination,
    maxLamports: input.lamports,
  });
  assert.equal(transfer.format, "legacy");
  assert.equal(transfer.lamports, input.lamports);
  assert.equal(
    calls.at(-1).params[0],
    Buffer.from(plan.message).toString("base64"),
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    [
      "getGenesisHash",
      "getVersion",
      "getSlot",
      "getMinimumBalanceForRentExemption",
      "getAccountInfo",
      "getMultipleAccounts",
      "getLatestBlockhash",
      "getFeeForMessage",
    ],
  );
  for (const { url, init } of calls) {
    assert.equal(url, "https://edgenet.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    for (const privateBytes of [
      input.publicKey,
      options.challenge,
      options.proof,
    ])
      assert.ok(
        !init.body.includes(Buffer.from(privateBytes).toString("base64")),
      );
  }
});

test("untrusted RPC responses and insufficient balances fail closed", async () => {
  const { results, options } = fixture();
  const gate = results.getAccountInfo.value;
  for (const override of [
    { getGenesisHash: main },
    { getAccountInfo: bank(94, null) },
    { getAccountInfo: bank(92, gate) },
    { getAccountInfo: bank(94, { ...gate, owner: system }) },
    { getAccountInfo: bank(94, { ...gate, data: ["Af8AAAAAAAAA", "base64"] }) },
    { getMultipleAccounts: bank(95, [account(2895879), null]) },
    {
      getMultipleAccounts: bank(95, [
        account(3000000),
        { ...account(900000), space: 4 },
      ]),
    },
    { getMultipleAccounts: bank(95, [null, null]) },
    { getFeeForMessage: bank(97, 5001) },
    { getFeeForMessage: bank(97, null) },
    { getFeeForMessage: bank(94, 5000) },
  ]) {
    const before = { ...results };
    Object.assign(results, override);
    await assert.rejects(planSolMigration(options));
    Object.assign(results, before);
  }
  await assert.rejects(
    planSolMigration({
      ...options,
      fetch: async () => Response.json({ result: edge, id: "bad" }),
    }),
  );
});

function archivedFunding() {
  // Reconstruct test terms only. Real callers keep their plan separately.
  // The recipient's public key follows the next v2 message, tag and bump.
  const { migration, migrationId: signature } = sample;
  const message = Buffer.from(migration.transaction[0], "base64").subarray(65);
  const wire = Buffer.from(sample.record.transaction[0], "base64");
  const plan = {
    network: "edgenet",
    genesisHash: edge,
    source: sample.source,
    destination: sample.sender,
    publicKey: wire.subarray(166, 166 + 1312),
    message,
    recentBlockhash: bs58.encode(message.subarray(100, 132)),
    lamports: "2000000",
    feeLamports: "5000",
    maxFeeLamports: "5000",
    slot: migration.slot,
  };
  return { plan, signature };
}

function archivedPair() {
  const { sender, recipient, lamports, transactionId, record } = sample;
  const wire = Buffer.from(record.transaction[0], "base64");
  return {
    funding: archivedFunding(),
    native: { wire, sender, recipient, lamports, transactionId },
  };
}

const jsonBytes = (record) => Buffer.from(JSON.stringify(record));

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const file = (record) => Buffer.from(JSON.stringify(record, null, 2) + "\n");
const approvalInput = () => ({ ...archivedPair(), lastSlot: 555506 });

test("migration export reproduces the independently pinned v1 file from either plan shape", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail());
  const funding = file(sample.migration);
  const payment = file(sample.record);
  const expected = approvalInput();
  const result = createSolMigrationApproval(funding, payment, expected);
  assert.ok(Object.isFrozen(result));
  assert.equal(result.sha256, "a340a3f59c4d2613383cbc2c2441c8726c924965296b753548e674cbc81802a3");
  assert.equal(result.sha256, sha(result.json));
  assert.ok(Buffer.byteLength(result.json) <= 16 * 1024);
  assert.deepEqual(result.pair, inspectSolMigrationPair(funding, payment, archivedPair()));
  assert.equal(result.pair.finalized, false);

  // Additional plan fields describe the earlier planning session. Do not export them.
  const full = {
    reserveLamports: "890880", sourceAfterLamports: "890880",
    destinationAfterLamports: "2000000", lastValidBlockHeight: 12345,
    proofExpiresAt: 123456, format: "legacy", sourceScheme: "Ed25519",
    destinationScheme: "ML-DSA-44", destinationProofVerified: true, broadcastSupported: false,
    ...Object.fromEntries(Object.entries(expected.funding.plan).reverse()),
  };
  expected.funding.plan = Object.freeze(full);
  expected.native = Object.fromEntries(Object.entries(expected.native).reverse());
  assert.deepEqual(createSolMigrationApproval(funding, payment, expected), result);
  assert.equal(fetch.mock.callCount(), 0);
});

test("migration export hashes the exact verified subviews and never follows custom iterators", () => {
  const funding = file(sample.migration);
  const payment = file(sample.record);
  const short = Buffer.concat([Buffer.of(0), payment, Buffer.of(0)]).subarray(1, -1);
  const expected = approvalInput();
  const initial = createSolMigrationApproval(funding, payment, expected);
  const spaced = Buffer.concat([funding, Buffer.from(" ")]);
  const fundingHash = sha(spaced);
  for (const view of [short, spaced, expected.funding.plan.message, expected.funding.plan.publicKey, expected.native.wire]) {
    Object.defineProperty(view, Symbol.iterator, { value: () => assert.fail() });
    Object.defineProperty(view, "length", { value: 0 });
  }
  const result = createSolMigrationApproval(spaced, short, expected);
  const parsed = JSON.parse(result.json);
  assert.equal(parsed.funding.sha256, fundingHash);
  assert.deepEqual(parsed.native, JSON.parse(initial.json).native);
  assert.notEqual(result.sha256, initial.sha256);
  assert.deepEqual(result.pair, initial.pair);
  spaced[0] ^= 1;
  expected.native.wire[0] ^= 1;
  assert.notEqual(spaced[0], funding[0]);
  assert.notEqual(expected.native.wire[0], Buffer.from(parsed.native.wire, "base64")[0]);
  assert.throws(() => createSolMigrationApproval(spaced, short, expected));
  assert.equal(sha(result.json), result.sha256);
});

test("migration export requires explicit independent terms and an inclusive slot limit", () => {
  const first = file(sample.migration);
  const second = file(sample.record);
  for (const lastSlot of [undefined, null, 0, 555505, "555506", 555506.1, Infinity, 2 ** 53]) {
    assert.throws(() => createSolMigrationApproval(first, second, { ...archivedPair(), lastSlot }));
  }
  for (const edit of [
    ({ funding }) => { funding.plan.slot++; },
    ({ funding }) => { funding.plan.network = "mainnet-beta"; },
    ({ funding }) => { funding.plan.maxFeeLamports = "4999"; },
    ({ funding }) => { funding.plan.message[0] ^= 1; },
    ({ funding }) => { delete funding.plan.publicKey; },
    ({ funding }) => { funding.plan.extra = true; },
    ({ funding }) => { delete funding.signature; },
    ({ native }) => { native.recipient = sample.source; },
    ({ native }) => { native.wire[3000] ^= 1; },
    ({ native }) => { delete native.lamports; },
    ({ native }) => { native.sha256 = sha(second); },
  ]) {
    const input = approvalInput();
    edit(input);
    assert.throws(() => createSolMigrationApproval(first, second, input));
  }
  const input = approvalInput();
  let called = false;
  Object.defineProperty(input.funding.plan, "source", {
    get() { called = true; return sample.source; },
  });
  assert.throws(() => createSolMigrationApproval(first, second, input));
  assert.equal(called, false);
});

test("migration export rejects ambiguous or oversized evidence and preserves unknown order", () => {
  const first = file(sample.migration);
  const second = file(sample.record);
  const exportPair = (a, b) => createSolMigrationApproval(a, b, approvalInput());
  const changed = structuredClone(sample.record);
  delete changed.meta.computeUnitsConsumed;
  changed.meta.loadedAccountsDataSize = 65_537;
  assert.throws(() => exportPair(first, file(changed)));
  changed.meta.loadedAccountsDataSize--;
  assert.equal(exportPair(first, file(changed)).pair.order, "later-slot");
  const oversized = Buffer.alloc(32 * 1024 + 1, 32);
  first.copy(oversized);
  assert.equal(exportPair(oversized.subarray(0, -1), second).pair.order, "later-slot");
  Object.defineProperty(oversized, "byteLength", { value: 1 });
  assert.throws(() => exportPair(oversized, second));
  assert.throws(() => exportPair(first, new Uint8ClampedArray(second)));
  assert.throws(() => exportPair(first, Buffer.from('{"slot":555506,' + second.toString().slice(1))));
  const sameSlot = { ...sample.record, slot: sample.migration.slot };
  assert.throws(() => exportPair(first, file(sameSlot)), /order/);
  assert.throws(
    () => exportPair(first, file({ ...sameSlot, transactionIndex: null })),
    { code: "QAVVI_ORDER_UNKNOWN" },
  );
  assert.equal(exportPair(first, file({ ...sameSlot, transactionIndex: 1 })).pair.order, "later-index");
});

test("migration pair links two independently checked receipts without asserting finality", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail());
  const fundingBytes = jsonBytes(sample.migration);
  const expected = archivedPair();
  const pair = inspectSolMigrationPair(
    fundingBytes,
    jsonBytes(sample.record),
    expected,
  );
  assert.deepEqual(pair, {
    funding: inspectSolMigrationSettlement(fundingBytes, expected.funding),
    native: inspectEdgenetSettlement(sample.record, expected.native),
    fundingIndex: 0,
    nativeIndex: 0,
    order: "later-slot",
    balanceChangeLamports: "0",
    finalized: false,
  });
  assert.ok([pair, pair.funding, pair.native].every(Object.isFrozen));
  assert.equal(pair.funding.destination, pair.native.feePayer);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a valid later ML-DSA transfer from a different payer cannot complete the pair", () => {
  const wire = Buffer.from(otherPayment.transaction[0], "base64");
  const { sender, recipient, lamports, transactionId } =
    inspectEdgenetTransfer(wire);
  const native = { wire, sender, recipient, lamports, transactionId };
  const funding = archivedFunding();
  const checked = inspectEdgenetSettlement(otherPayment, native);
  assert.ok(checked.slot > sample.migration.slot);
  assert.notEqual(checked.feePayer, funding.plan.destination);
  assert.throws(
    () => createSolMigrationApproval(
      jsonBytes(sample.migration),
      jsonBytes(otherPayment),
      { funding, native, lastSlot: checked.slot },
    ),
    /funded address/,
  );
  assert.throws(
    () => inspectSolMigrationPair(
      jsonBytes(sample.migration),
      jsonBytes(otherPayment),
      { funding, native },
    ),
    /funded address/,
  );
});

test("migration order needs a later slot or a strictly increasing same-slot index", () => {
  const { migration, record } = sample;
  const expected = archivedPair();
  const inspect = (first, second) =>
    inspectSolMigrationPair(
      jsonBytes({ ...migration, ...first }),
      jsonBytes({ ...record, ...second }),
      expected,
    );
  const same = { slot: migration.slot, transactionIndex: 1 };
  assert.equal(inspect({}, same).order, "later-index");
  assert.equal(inspect({ transactionIndex: 8 }, {}).order, "later-slot");
  const missing = inspect({ transactionIndex: undefined }, { transactionIndex: null });
  assert.equal(missing.fundingIndex, null);
  assert.equal(missing.nativeIndex, null);
  for (const transactionIndex of [null, undefined]) {
    const unknown = { code: "QAVVI_ORDER_UNKNOWN" };
    assert.throws(() => inspect({ transactionIndex }, same), unknown);
    assert.throws(() => inspect({}, { ...same, transactionIndex }), unknown);
  }
  assert.throws(() => inspect({ transactionIndex: 1 }, same), /order/);
  assert.throws(() => inspect({ transactionIndex: 2 }, same), /order/);
  assert.throws(() => inspect({}, { slot: migration.slot - 1 }), /order/);
  assert.throws(() => inspect({}, { transactionIndex: "0" }));
});

test("balance differences compare the funded account across slots, separately from ordering", () => {
  for (const delta of [-50, 50]) {
    const funding = structuredClone(sample.migration);
    const payment = structuredClone(sample.record);
    // Pre-existing SOL and intervening activity can both change this balance.
    for (const key of ["preBalances", "postBalances"]) {
      funding.meta[key][1] += 100;
      payment.meta[key][0] += 100 + delta;
    }
    const pair = inspectSolMigrationPair(
      jsonBytes(funding),
      jsonBytes(payment),
      archivedPair(),
    );
    assert.equal(pair.balanceChangeLamports, String(delta));
    assert.equal(pair.order, "later-slot");
  }
});

test("migration pair rejects ambiguous bytes on either side and altered approval terms", () => {
  const funding = jsonBytes(sample.migration);
  const payment = jsonBytes(sample.record);
  const expected = archivedPair();
  const duplicate = (bytes) =>
    Buffer.from(bytes.toString().replace('"err":null', '"err":1,"err":null'));
  for (const [a, b] of [
    [duplicate(funding), payment],
    [funding, duplicate(payment)],
    [payment, funding],
    [funding, sample.record],
    [funding, Buffer.from("null")],
  ]) assert.throws(() => inspectSolMigrationPair(a, b, expected));
  expected.native.wire[3000] ^= 1;
  assert.throws(() => inspectSolMigrationPair(funding, payment, expected));
  const changed = archivedPair();
  changed.funding.plan.lamports = "1";
  assert.throws(() => inspectSolMigrationPair(funding, payment, changed));
});

function replay(fields) {
  return verifySolMigrationSettlement({
    ...archivedFunding(),
    fetch: async (_, init) => {
      const { method, id } = JSON.parse(init.body);
      if (method === "getGenesisHash")
        return Response.json({ jsonrpc: "2.0", id, result: edge });
      assert.equal(method, "getTransaction");
      return new Response(`{"jsonrpc":"2.0","id":"${id}",${fields}}`);
    },
  });
}

test("migration rejects ambiguous getTransaction JSON before checking finality", async () => {
  const { migration } = sample;
  const good = `"result":${JSON.stringify(migration)}`;
  assert.equal((await replay(good)).finalized, true);
  for (const fields of [
    `"result":null,${good}`,
    good.replace('"fee":5000', '"fee":5000.0000000000001'),
  ]) {
    assert.notEqual(fields, good);
    assert.deepEqual(JSON.parse(`{${fields}}`).result, migration);
    await assert.rejects(replay(fields), {
      message: "Could not verify the Solana migration response.",
    });
  }
});

test("migration rejects contradictory evidence even with the original signed transfer", async () => {
  const { migration, migrationId } = sample;
  const { meta } = migration;
  const good = { ...migration, transactionIndex: 0, signature: migrationId };
  const verify = (record) => replay(`"result":${JSON.stringify(record)}`);
  const inspect = (record) =>
    inspectSolMigrationSettlement(
      Buffer.from(JSON.stringify(record)),
      archivedFunding(),
    );
  const receipt = await verify(good);
  assert.equal(receipt.finalized, true);
  assert.deepEqual(inspect(good), { ...receipt, finalized: false });
  for (const patch of [
    { signature: sample.source },
    { transactionId: sample.source },
    { result: null },
    { transactionIndex: "0" },
    { slot: migration.slot - 1 },
    ...[
      { error: null },
      { status: { Err: "AccountInUse" } },
      { status: { Ok: null, Err: null } },
      { computeUnitsConsumed: "150" },
      { rewards: [{}] },
      { loadedAddresses: { readonly: [sample.source], writable: [] } },
      { innerInstructions: [{}] },
      { preTokenBalances: [{}] },
      { postTokenBalances: [{}] },
      { returnData: {} },
      // Balances reconcile and fee is below the cap, but the quote differs.
      { fee: 4999, postBalances: [995001, 2000000, 1] },
    ].map((change) => ({ meta: { ...meta, ...change } })),
  ]) {
    const record = { ...good, ...patch };
    await assert.rejects(verify(record), JSON.stringify(patch));
    assert.throws(() => inspect(record), JSON.stringify(patch));
  }
});

test("offline migration uses bounded result bytes and independently retained terms", () => {
  const json = JSON.stringify(sample.migration);
  const bytes = new TextEncoder().encode(json);
  const expected = archivedFunding();
  const checked = inspectSolMigrationSettlement(bytes, expected);
  assert.ok(Object.isFrozen(checked));
  assert.equal(checked.finalized, false);
  assert.equal(checked.slot, sample.migration.slot);
  assert.equal(checked.signature, sample.migrationId);
  const padded = Buffer.from(json.padEnd(32 * 1024));
  assert.deepEqual(inspectSolMigrationSettlement(padded, expected), checked);
  for (const invalid of [
    sample.migration,
    Buffer.from("null"),
    Buffer.from(`{"result":${json}}`),
    Buffer.from(json.replace('"fee":5000', '"fee":4999,"fee":5000')),
    Buffer.from(json.replace('"fee":5000', '"fee":5000.0000000000001')),
    Buffer.concat([padded, Buffer.of(32)]),
  ]) {
    assert.throws(() => inspectSolMigrationSettlement(invalid, expected));
  }
  const { plan } = expected;
  for (const patch of [
    { signature: sample.source },
    { plan: { ...plan, genesisHash: main } },
    { plan: { ...plan, lamports: "1" } },
    { plan: { ...plan, maxFeeLamports: "4999" } },
    { plan: { ...plan, publicKey: new Uint8Array(1312) } },
    { fetch: globalThis.fetch },
  ]) {
    assert.throws(() =>
      inspectSolMigrationSettlement(bytes, { ...expected, ...patch }),
    );
  }
});

test("finality matches payer signature, exact transaction, fees and both balance changes", async () => {
  const { results, payer, options, fetch, calls } = fixture();
  const plan = await planSolMigration(options);
  const sig = ed25519.sign(plan.message, payer.secretKey);
  payer.secretKey.fill(0);
  const signature = bs58.encode(sig);
  const verify = () => verifySolMigrationSettlement({ plan, signature, fetch });
  await assert.rejects(verify(), { code: "QAVVI_NOT_FINALIZED" });
  const good = {
    slot: 99,
    version: "legacy",
    transaction: [
      Buffer.concat([Buffer.of(1), sig, plan.message]).toString("base64"),
      "base64",
    ],
    meta: {
      err: null,
      fee: 5000,
      preBalances: [2895880, 0, 1],
      postBalances: [890880, 2000000, 1],
    },
  };
  results.getTransaction = good;
  const receipt = await verify();
  assert.equal(receipt.finalized, true);
  assert.equal(receipt.slot, 99);
  assert.equal(calls.at(-1).params[1].commitment, "finalized");
  for (const patch of [
    { slot: 96 },
    { version: 2 },
    { transaction: ["", "base64"] },
    { meta: { ...good.meta, fee: 4999 } },
    { meta: { ...good.meta, err: {} } },
    { meta: { ...good.meta, postBalances: [890881, 1999999, 1] } },
  ]) {
    results.getTransaction = { ...good, ...patch };
    await assert.rejects(verify());
  }
  const count = calls.length;
  plan.message[149] ^= 1;
  await assert.rejects(verify());
  assert.equal(calls.length, count);
});
