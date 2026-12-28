import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { runDevnet } from "../src/capsules/devnet-run.js";
import { createSolanaWorker, reviewTransfer } from "../src/capsules/solana.js";
import { verifyDevnetSettlement } from "../src/capsules/settlement.js";

const genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

// No external requests. Real ephemeral Ed25519 signatures and encrypted worker
// calls, with a protocol double for TDX. DCAP is covered by capsule-tdx.
async function session(t, opts = {}) {
  const events = [];
  const seed = randomBytes(32);
  const publicKey = ed25519.getPublicKey(seed);
  const policy = {
    genesisHash: genesis,
    sender: bs58.encode(publicKey),
    recipient: bs58.encode(randomBytes(32)),
    maxLamports: "1000000",
  };
  const blockhash = bs58.encode(randomBytes(32));
  const workerSeed = randomBytes(32);
  const worker = await createSolanaWorker({
    seed: workerSeed,
    ...(opts.walletPolicy ? { walletPolicy: true } : { policy }),
    attest: opts.software ? undefined : (data) => data,
  });
  workerSeed.fill(0);
  t.after(() => {
    seed.fill(0);
    worker.close();
  });
  const chains = ["solana:devnet"];
  const feature = "solana:signTransaction";
  const account = {
    address: policy.sender,
    publicKey,
    chains,
    features: [feature],
  };
  let signed, record, challenge, simulated;
  const wallet = {
    version: "1.0.0",
    accounts: [account],
    chains,
    features: {
      [feature]: {
        version: "1.0.0",
        supportedTransactionVersions: [0],
        async signTransaction(input) {
          events.push("sign");
          assert.equal(input.chain, chains[0]);
          assert.equal(input.account, account);
          const wire = new Uint8Array(input.transaction);
          assert.equal(wire[0], 1);
          assert.ok(wire.subarray(1, 65).every((b) => b === 0));
          const message = wire.subarray(65);
          assert.equal(reviewTransfer(message, policy).lamports, "1000000");
          if (opts.edit) message[message.length - 2] ^= 1;
          wire.set(ed25519.sign(message, seed), 1);
          signed = Buffer.from(wire).toString("base64");
          return [{ signedTransaction: wire }];
        },
      },
    },
  };
  async function fetch(url, init) {
    assert.equal(url, "https://api.devnet.solana.com");
    assert.equal(init.redirect, "error");
    const { jsonrpc, id, method, params } = JSON.parse(init.body);
    events.push(method);
    const reply = (result) => Response.json({ jsonrpc, id, result });
    switch (method) {
      case "getGenesisHash":
        return reply(
          opts.wrongNetworkAt === events.filter((e) => e === method).length
            ? "wrong"
            : genesis,
        );
      case "getBalance":
        assert.equal(params[0], policy.sender);
        return reply({ value: opts.balance ?? 3000000 });
      case "getMinimumBalanceForRentExemption":
        return reply(890880);
      case "getLatestBlockhash":
        return reply({ value: { blockhash, lastValidBlockHeight: 10 } });
      case "getFeeForMessage":
        assert.ok(events.includes("approve") && !opts.decline);
        assert.equal(
          reviewTransfer(Buffer.from(params[0], "base64"), policy)
            .recentBlockhash,
          blockhash,
        );
        return reply({ value: opts.fee ?? 5000 });
      case "isBlockhashValid":
        assert.equal(params[0], blockhash);
        return reply({ value: !opts.expired });
      case "simulateTransaction":
        simulated = params[0];
        assert.ok(events.includes("approve") && !opts.decline);
        assert.ok(!events.includes("sign"));
        assert.equal(params[1].sigVerify, false);
        assert.deepEqual(
          Buffer.from(simulated, "base64").subarray(0, 65),
          Buffer.concat([Buffer.of(1), Buffer.alloc(64)]),
        );
        assert.equal(params[1].replaceRecentBlockhash, false);
        assert.equal(params[1].encoding, "base64");
        if (opts.editSimulation) {
          const result = { value: { err: null, fee: 5000 } };
          const text = JSON.stringify({ jsonrpc, id, result });
          return new Response(opts.editSimulation(text));
        }
        return reply({ value: opts.simulation ?? { err: null, fee: 5000 } });
      case "sendTransaction":
        assert.ok(record);
        assert.equal(params[0], signed);
        assert.deepEqual(params[1], {
          encoding: "base64",
          skipPreflight: false,
          preflightCommitment: "confirmed",
          maxRetries: 0,
        });
        assert.equal(
          record.signature,
          bs58.encode(Buffer.from(signed, "base64").subarray(1, 65)),
        );
        if (opts.lost) throw Error("RPC connection lost");
        return reply(opts.wrongId ? "wrong" : record.signature);
      case "getTransaction":
        assert.equal(params[0], record.signature);
        assert.equal(params[1].commitment, "finalized");
        return reply({
          slot: 100,
          version: 0,
          transaction: [signed, "base64"],
          meta: {
            err: null,
            fee: 5000,
            preBalances: [3000000, 0, 1],
            postBalances: [1995000, 1000000, 1],
          },
        });
      default:
        assert.fail("Unexpected RPC method.");
    }
  }
  const args = {
    policy,
    walletPolicy: opts.walletPolicy ?? false,
    wallet,
    account,
    transport: worker,
    workerPin: worker.fingerprint,
    fetch,
    verifyHardware({ quote, reportData }) {
      events.push("attest");
      if (opts.rejectAfterSigning && signed) return false;
      return !opts.badQuote && Buffer.from(quote).equals(reportData);
    },
    store: {
      issue() {
        challenge = randomBytes(32).toString("hex");
        return challenge;
      },
      consume(value, expiresAt) {
        events.push("consume");
        if (!challenge) return opts.allowReplay === true;
        assert.equal(value, challenge);
        assert.ok(expiresAt > Date.now());
        challenge = null;
        return !opts.replay;
      },
    },
    async confirm({ hardwareVerified, transfer }, fee) {
      events.push("approve");
      assert.equal(hardwareVerified, true);
      assert.equal(transfer.recipient, policy.recipient);
      assert.equal(transfer.lamports, policy.maxLamports);
      assert.equal(fee, 10000);
      return !opts.decline;
    },
    async reserve(item) {
      events.push("reserve");
      if (record || opts.reserved) return false;
      record = structuredClone(item);
      return true;
    },
  };
  return {
    args,
    events,
    verify: () =>
      verifyDevnetSettlement({
        ...record,
        fetch,
        verifyHardware: args.verifyHardware,
      }),
    assertSimulation() {
      const wire = Buffer.from(simulated, "base64");
      assert.deepEqual(
        wire.subarray(65),
        Buffer.from(signed, "base64").subarray(65),
      );
    },
  };
}

test("devnet review requires approval, signs once, reserves before one submission and checks finalized bytes", async (t) => {
  const { args, events, verify, assertSimulation } = await session(t);
  const signature = await runDevnet(args);
  assertSimulation();
  assert.deepEqual(
    events.filter((event) =>
      ["approve", "consume", "sign", "reserve", "sendTransaction"].includes(
        event,
      ),
    ),
    ["approve", "consume", "sign", "reserve", "sendTransaction"],
  );
  assert.ok(events.includes("attest"));
  assert.ok(events.indexOf("attest") < events.indexOf("approve"));
  assert.ok(events.lastIndexOf("attest") > events.indexOf("sign"));
  assert.ok(
    events.indexOf("simulateTransaction") < events.indexOf("sendTransaction"),
  );
  assert.deepEqual(await verify(), {
    kind: "sol-transfer",
    sender: args.policy.sender,
    recipient: args.policy.recipient,
    lamports: "1000000",
    slot: 100,
    fee: 5000,
    signature,
    hardwareVerified: true,
  });
});

test("missing, rejected or downgraded hardware evidence cannot reach the approval prompt", async (t) => {
  for (const opts of [
    { missing: true },
    { software: true },
    { badQuote: true },
  ]) {
    const { args, events } = await session(t, opts);
    if (opts.missing) delete args.verifyHardware;
    await assert.rejects(runDevnet(args), /hardware|attestation|TDX/);
    assert.ok(
      !events.some((x) => ["approve", "sign", "sendTransaction"].includes(x)),
    );
  }
});

test("wrong devnet, insufficient funds, invalid fee, declined consent, expiry or replay stop before signing", async (t) => {
  for (const [options, error] of [
    [{ wrongNetworkAt: 1 }, /network/],
    [{ wrongNetworkAt: 3 }, /network/],
    [{ balance: 1 }, /funding/],
    [{ fee: 10001 }, /fee/],
    [{ decline: true }, /not approved/],
    [{ expired: true }, /Blockhash/],
    [{ replay: true }, /already used/],
  ]) {
    const { args, events } = await session(t, options);
    await assert.rejects(runDevnet(args), error);
    if (options.decline) {
      assert.ok(!events.includes("getFeeForMessage"));
      assert.ok(!events.includes("simulateTransaction"));
    }
    assert.ok(!events.includes("sign"));
    assert.ok(!events.includes("sendTransaction"));
  }
});

test("wallet edits, failed simulation, changed fee or refused reservation block submission", async (t) => {
  for (const [opts, error] of [
    [{ edit: true }, /changed/],
    [{ wrongNetworkAt: 4 }, /network/],
    [{ rejectAfterSigning: true }, /attestation/],
    [{ simulation: { err: "failed" } }, /Simulation/],
    [{ simulation: { err: null, fee: 5001 } }, /Simulation/],
    [{ reserved: true }, /reserved/],
  ]) {
    const { args, events } = await session(t, opts);
    await assert.rejects(runDevnet(args), error);
    if (opts.simulation) assert.ok(!events.includes("sign"));
    assert.ok(!events.includes("sendTransaction"));
  }
});

test("conflicting simulation errors and rounded fees stop before devnet signing", async (t) => {
  for (const editSimulation of [
    (s) => s.replace('"err":', '"\\u0065rr":"untrusted provider text",$&'),
    (s) => s.replace('"fee":5000', "$&.00000000000000001"),
  ]) {
    const { args, events } = await session(t, { editSimulation });
    await assert.rejects(runDevnet(args), {
      message: "Could not verify the Solana RPC record.",
    });
    assert.equal(events.at(-1), "simulateTransaction");
    for (const event of ["sign", "reserve", "sendTransaction"])
      assert.ok(!events.includes(event));
  }
});

test("lost RPC reply or substituted transaction ID leaves a single reservation for read-only recovery", async (t) => {
  for (const [opts, error] of [
    [{ lost: true }, /connection lost/],
    [{ wrongId: true }, /transaction ID/],
  ]) {
    const { args, events, verify } = await session(t, opts);
    await assert.rejects(runDevnet(args), error);
    assert.equal((await verify()).hardwareVerified, true);
    assert.equal(events.filter((e) => e === "sendTransaction").length, 1);
    assert.equal(events.filter((e) => e === "reserve").length, 1);
  }
});

test("hardware probe needs neither funds nor a signer and consumes its challenge", async (t) => {
  const { args, events } = await session(t, { balance: 0 });
  await runDevnet({
    ...args,
    probeOnly: true,
    wallet: null,
    account: null,
    confirm: null,
    reserve: null,
  });
  assert.deepEqual(events, [
    "getGenesisHash",
    "getLatestBlockhash",
    "attest",
    "attest",
    "attest",
    "consume",
    "consume",
  ]);
  const bad = await session(t, { badQuote: true });
  await assert.rejects(
    () => runDevnet({ ...bad.args, probeOnly: true }),
    /attestation failed/,
  );
  assert.ok(!bad.events.includes("consume"));
  const replay = await session(t, { allowReplay: true, walletPolicy: true });
  await assert.rejects(
    runDevnet({ ...replay.args, probeOnly: true }),
    /replay check/,
  );
  assert.ok(!replay.events.includes("approve"));
});

test("devnet wallet-policy mode verifies settlement and refuses profile changes before disclosure", async (t) => {
  const sample = await session(t, { walletPolicy: true });
  const signature = await runDevnet(sample.args);
  const result = await sample.verify();
  assert.equal(result.signature, signature);
  assert.equal(result.hardwareVerified, true);
  assert.equal(sample.events.filter((event) => event === "sign").length, 1);
  for (const workerMode of [true, false]) {
    const { args, events } = await session(t, { walletPolicy: workerMode });
    let disclosed = false;
    await assert.rejects(
      runDevnet({
        ...args,
        walletPolicy: !workerMode,
        transport: {
          ...args.transport,
          review() {
            disclosed = true;
          },
        },
      }),
      /Unexpected Capsule worker/,
    );
    assert.equal(disclosed, false);
    assert.ok(!events.includes("sign"));
  }
});
