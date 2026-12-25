import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { observeProjectLaunch } from "../examples/solana/project-observation.mjs";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import {
  compareProjectLaunchObservation,
  prepareProjectLaunchObservation,
  verifyProjectHistory,
} from "../src/project-history.mjs";

const fixture = (name) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"),
  );
const launch = fixture("project-launch");
const registration = fixture("project-history");
const { signature, execution } = launch.rows[0].proof;
const pins = { expectedMint: launch.mint };
const endpoint = "https://api.mainnet-beta.solana.com";
const failure = {
  message: "Could not corroborate the project launch with the public RPC.",
};
const reply = (id, result) => Response.json({ jsonrpc: "2.0", id, result });

beforeEach((t) => {
  const blocked = t.mock.method(globalThis, "fetch", () => {
    throw Error("Unexpected fetch");
  });
  t.after(() => assert.equal(blocked.mock.callCount(), 0));
});

function reader(calls, transaction = execution) {
  return async (url, init) => {
    const request = JSON.parse(init.body);
    calls.push({ url, init, request });
    return reply(
      request.id,
      request.method === "getGenesisHash" ? mainnetGenesis : transaction,
    );
  };
}

test("a public launch observation sends only the two fixed reads and agrees with offline comparison", async () => {
  const calls = [];
  const result = await observeProjectLaunch(launch, pins, {
    endpoint,
    fetchImpl: reader(calls),
  });
  assert.deepEqual(
    result,
    compareProjectLaunchObservation(launch, pins, {
      genesisHash: mainnetGenesis,
      transaction: execution,
    }),
  );
  assert.equal(result.transactionMatched, true);
  assert.equal(result.consensusVerified, false);
  assert.equal(calls.length, 2);
  const [first, second] = calls.map(({ request }) => request.id);
  assert.notEqual(first, second);
  assert.deepEqual(
    calls.map(({ request }) => request),
    [
      { jsonrpc: "2.0", id: first, method: "getGenesisHash", params: [] },
      {
        jsonrpc: "2.0",
        id: second,
        method: "getTransaction",
        params: [
          signature,
          {
            commitment: "finalized",
            encoding: "base64",
            maxSupportedTransactionVersion: 0,
          },
        ],
      },
    ],
  );
  for (const { url, init } of calls) {
    assert.equal(url, endpoint);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("no requests for registrations, wrong pins, invalid, shorter or divergent histories", async () => {
  const calls = [];
  const transport = { endpoint, fetchImpl: reader(calls) };
  const { checkpoint } = verifyProjectHistory(launch, pins);
  const otherHash = "a".repeat(64);
  for (const [data, options] of [
    [registration, { expectedMint: registration.mint }],
    [launch, { expectedMint: registration.mint }],
    [{ ...launch, rows: [] }, pins],
    [
      launch,
      {
        ...pins,
        checkpoint: { ...checkpoint, sequence: 1, headHash: otherHash },
      },
    ],
    [
      launch,
      {
        ...pins,
        checkpoint: {
          ...checkpoint,
          firstHash: otherHash,
          headHash: otherHash,
        },
      },
    ],
  ])
    await assert.rejects(
      observeProjectLaunch(data, options, transport),
      failure,
    );
  assert.equal(calls.length, 0);
});

test("only the explicit anonymous public origin can receive the signature", async () => {
  const calls = [];
  for (const destination of [
    undefined,
    "http://api.mainnet-beta.solana.com",
    "https://127.0.0.1",
    "https://private@api.mainnet-beta.solana.com",
    endpoint + ".example",
    endpoint + "/?key=private",
    endpoint + "#private",
    launch.rows[0].record.payload.website,
  ]) {
    await assert.rejects(
      observeProjectLaunch(launch, pins, {
        endpoint: destination,
        fetchImpl: reader(calls),
      }),
      failure,
    );
  }
  assert.equal(calls.length, 0);
});

test("bad genesis responses fail before sending a signature and never echo errors", async () => {
  for (const respond of [
    () => {
      throw Error("private transport error");
    },
    () => Response.redirect("https://private.example"),
    () => new Response("private error", { status: 503 }),
    () =>
      new Response(new Uint8Array([0xff]), {
        headers: { "content-type": "application/json" },
      }),
    (id) => Response.json({ jsonrpc: "1.0", id, result: mainnetGenesis }),
    () => reply("wrong-id", mainnetGenesis),
    (id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        error: "private",
        result: mainnetGenesis,
      }),
    (id) => Response.json({ jsonrpc: "2.0", id }),
    (id) => reply(id, "wrong-cluster"),
    (id) => reply(id, mainnetGenesis + " ".repeat(4096)),
  ]) {
    let requests = 0;
    const fetchImpl = async (_, init) => {
      requests++;
      return respond(JSON.parse(init.body).id);
    };
    await assert.rejects(
      observeProjectLaunch(launch, pins, { endpoint, fetchImpl }),
      failure,
    );
    assert.equal(requests, 1);
  }
});

test("missing, inconsistent and oversized transaction results stop without a retry", async () => {
  for (const transaction of [
    null,
    { ...execution, slot: execution.slot + 1 },
    { ...execution, transaction: ["invalid", "base64"] },
    { ...execution, logs: "X".repeat(128 * 1024) },
  ]) {
    const calls = [];
    await assert.rejects(
      observeProjectLaunch(launch, pins, {
        endpoint,
        fetchImpl: reader(calls, transaction),
      }),
      failure,
    );
    assert.equal(calls.length, 2);
  }
});

test("the checked history must remain the same while awaiting RPC data", async () => {
  const options = { ...pins };
  const pending = observeProjectLaunch(launch, options, {
    endpoint,
    fetchImpl: reader([]),
  });
  options.expectedCreator = launch.rows[0].record.payload.wallet;
  await assert.rejects(pending, failure);
});

test("a stalled transport that ignores cancellation still times out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const fetchImpl = (_, init) => {
    signal = init.signal;
    return new Promise(() => {});
  };
  const pending = observeProjectLaunch(launch, pins, { endpoint, fetchImpl });
  t.mock.timers.tick(10_001);
  await assert.rejects(pending, failure);
  assert.equal(signal.aborted, true);
});

// Replace the export's assertions with other individually valid values
// during the read. The final export and the supplied RPC will agree.
async function changeWhileReading(original, transaction, edit, phase, reverse) {
  const bundle = structuredClone(original);
  const options = { expectedMint: bundle.mint };
  const execution = bundle.rows[0].proof.execution;
  const rpc = structuredClone(transaction);
  if (reverse) edit(rpc, 1);
  else edit(execution, 1);
  const before = verifyProjectHistory(bundle, options);
  assert.throws(() =>
    compareProjectLaunchObservation(bundle, options, {
      genesisHash: mainnetGenesis,
      transaction: rpc,
    }),
  );
  const calls = [];
  const fetchImpl = async (_, init) => {
    const { method, id } = JSON.parse(init.body);
    calls.push(method);
    if (method === phase) edit(execution, reverse ? 1 : -1);
    return reply(id, method === "getGenesisHash" ? mainnetGenesis : rpc);
  };
  await assert.rejects(
    observeProjectLaunch(bundle, options, { endpoint, fetchImpl }),
    failure,
  );
  assert.deepEqual(calls, ["getGenesisHash", "getTransaction"]);
  const after = compareProjectLaunchObservation(bundle, options, {
    genesisHash: mainnetGenesis,
    transaction: rpc,
  });
  assert.deepEqual(after.history, before);
}

for (const phase of ["getGenesisHash", "getTransaction"]) {
  test("slot and fee cannot be replaced during " + phase, async () => {
    const archive = fixture("project-mainnet-observation");
    for (const edit of [
      (e, n) => (e.slot += n),
      (e, n) => (e.meta.fee += n),
      (e, n) => {
        e.slot += n;
        e.meta.fee += n;
      },
    ]) {
      for (const reverse of [true, false])
        await changeWhileReading(
          archive.export,
          archive.evidence.transaction,
          edit,
          phase,
          reverse,
        );
    }
  });

  test("sponsored balances cannot be rewritten during " + phase, async () => {
    const sponsored = fixture("project-launch-profiles")[1];
    const transaction = sponsored.rows[0].proof.execution;
    for (const edit of [
      (e, n) => {
        e.meta.preBalances[0] += n;
        e.meta.postBalances[0] += n;
      },
      (e, n) => {
        e.meta.postBalances[2] += n;
        e.meta.postBalances[3] -= n;
      },
    ]) {
      for (const reverse of [true, false])
        await changeWhileReading(sponsored, transaction, edit, phase, reverse);
    }
  });
}

test("a stable sponsored export matches its synthetic execution without exposing balances", async () => {
  const bundle = fixture("project-launch-profiles")[1];
  const options = { expectedMint: bundle.mint };
  const transaction = structuredClone(bundle.rows[0].proof.execution);
  const calls = [];
  const result = await observeProjectLaunch(bundle, options, {
    endpoint,
    fetchImpl: reader(calls, transaction),
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(
    result,
    compareProjectLaunchObservation(bundle, options, {
      genesisHash: mainnetGenesis,
      transaction,
    }),
  );
  assert.equal(result.feeLamports, 15000);
  assert.equal(result.consensusVerified, false);
  assert.doesNotMatch(JSON.stringify(result), /preBalances|postBalances/);
});

test("an explicit creator pin cannot be dropped while an equivalent checkpoint remains", async () => {
  const { checkpoint } = verifyProjectHistory(launch, pins);
  const options = { ...pins, checkpoint, expectedCreator: checkpoint.creator };
  const pending = observeProjectLaunch(launch, options, {
    endpoint,
    fetchImpl: reader([]),
  });
  delete options.expectedCreator;
  await assert.rejects(pending, failure);
});

test("the SDK compares a prepared launch without exposing or serializing export metadata", () => {
  const { export: bundle, evidence } = fixture("project-mainnet-observation");
  const options = { expectedMint: bundle.mint };
  const { checkpoint } = verifyProjectHistory(bundle, options);
  options.checkpoint = Object.freeze(checkpoint);
  const ignored = {
    toJSON() {
      throw Error("untrusted metadata");
    },
  };
  bundle.snapshot = ignored;
  const meta = bundle.rows[0].proof.execution.meta;
  Object.defineProperty(meta, "logs", {
    get() {
      throw Error("unexpected access");
    },
  });
  meta.preBalances = [ignored]; // Not used for an unsponsored launch.
  const pending = prepareProjectLaunchObservation(bundle, options);
  assert.ok(Object.isFrozen(pending));
  assert.deepEqual(Object.keys(pending).sort(), ["compare", "signature"]);
  assert.equal(pending.signature, bundle.rows[0].proof.signature);
  assert.deepEqual(JSON.parse(JSON.stringify(pending)), {
    signature: pending.signature,
  });
  bundle.snapshot = null;
  assert.deepEqual(
    pending.compare(evidence),
    compareProjectLaunchObservation(bundle, options, evidence),
  );
  assert.throws(
    () => pending.compare({ ...evidence, transaction: null }),
    /Could not match/,
  );
  assert.throws(
    () => pending.compare({ ...evidence, genesisHash: "other" }),
    /Could not match/,
  );
  const tampered = structuredClone(evidence);
  tampered.transaction.transaction[0] = "bad packet";
  assert.throws(() => pending.compare(tampered), /Could not match/);
  assert.throws(
    () =>
      prepareProjectLaunchObservation(registration, {
        expectedMint: registration.mint,
      }),
    /Could not prepare/,
  );
});

test("replacing both the mint pin and launch cannot redirect a prepared check", () => {
  const bundle = structuredClone(launch);
  const options = { ...pins };
  const pending = prepareProjectLaunchObservation(bundle, options);
  const other = fixture("project-mainnet-observation");
  Object.assign(bundle, other.export);
  options.expectedMint = bundle.mint;
  assert.equal(
    compareProjectLaunchObservation(bundle, options, other.evidence)
      .transactionMatched,
    true,
  );
  assert.throws(() => pending.compare(other.evidence), /Could not match/);
});

test("the launch reader never invokes accessors on the transport or execution fields", async () => {
  const calls = [];
  let reads = 0;
  for (const key of ["endpoint", "fetchImpl", "slot", "fee", "transaction"]) {
    const bundle = structuredClone(launch);
    const settings = { endpoint, fetchImpl: reader(calls) };
    const input = bundle.rows[0].proof.execution;
    const target = Object.hasOwn(settings, key)
      ? settings
      : key === "fee"
        ? input.meta
        : input;
    const value = target[key];
    Object.defineProperty(target, key, {
      get() {
        reads++;
        return value;
      },
    });
    await assert.rejects(observeProjectLaunch(bundle, pins, settings), failure);
  }
  assert.equal(reads, 0);
  assert.equal(calls.length, 0);
});
