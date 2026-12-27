import test from "node:test";
import assert from "node:assert/strict";
import bs58 from "bs58";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  createMigrationChallenge,
  planSolMigration,
  inspectMigrationReadiness,
  verifySolMigrationSettlement,
} from "../src/capsules/migration.js";
import { deriveMlDsa44Address } from "../src/capsules/typed-signers.js";
import { reviewTransfer } from "../src/capsules/transfer.js";
import sample from "../examples/solana/edgenet-ml-dsa-transfer.json" with { type: "json" };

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

test("migration rejects ambiguous getTransaction JSON before checking finality", async () => {
  // Replay the archived funding transfer. Its recipient signs the next
  // transfer, which carries the public key after the v2 message, tag and bump.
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
  const verify = (fields) =>
    verifySolMigrationSettlement({
      plan,
      signature,
      fetch: async (_, init) => {
        const { method, id } = JSON.parse(init.body);
        if (method === "getGenesisHash")
          return Response.json({ jsonrpc: "2.0", id, result: edge });
        assert.equal(method, "getTransaction");
        return new Response(`{"jsonrpc":"2.0","id":"${id}",${fields}}`);
      },
    });
  const good = `"result":${JSON.stringify(migration)}`;
  assert.equal((await verify(good)).finalized, true);
  for (const fields of [
    `"result":null,${good}`,
    good.replace('"fee":5000', '"fee":5000.0000000000001'),
  ]) {
    assert.notEqual(fields, good);
    assert.deepEqual(JSON.parse(`{${fields}}`).result, migration);
    await assert.rejects(verify(fields), {
      message: "Could not verify the Solana migration response.",
    });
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
