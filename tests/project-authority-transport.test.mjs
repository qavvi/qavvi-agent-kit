import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { observeProjectAuthority } from "../examples/solana/project-observation.mjs";
import {
  compareProjectAuthorityObservation,
  prepareProjectAuthorityObservation,
  verifyProjectHistory,
} from "../src/project-history.mjs";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      new URL(`./fixtures/project-${name}.json`, import.meta.url),
      "utf8",
    ),
  );
const registration = fixture("qavvi");
const launch = fixture("mainnet-observation").export;
const direct = fixture("authority-direct");
const shared = fixture("authority-shared");
const pins = { expectedMint: registration.mint };
const endpoint = "https://api.mainnet-beta.solana.com";
const minimumSlot = direct.accounts.context.slot;
const failure = {
  message: "Could not compare project authority with the public RPC.",
};
const reply = (id, result) => Response.json({ jsonrpc: "2.0", id, result });

beforeEach((t) => {
  const blocked = t.mock.method(globalThis, "fetch", () => {
    throw Error("Unexpected network call");
  });
  t.after(() => assert.equal(blocked.mock.callCount(), 0));
});

function transport(calls, evidence = direct) {
  return {
    endpoint,
    minimumSlot,
    async fetchImpl(url, init) {
      const request = JSON.parse(init.body);
      calls.push({ url, init, request });
      return reply(
        request.id,
        request.method === "getGenesisHash"
          ? evidence.genesisHash
          : evidence.accounts,
      );
    },
  };
}

for (const [kind, bundle, evidence, status, split] of [
  ["registration", registration, direct, "match", "not-declared"],
  ["launch", launch, shared, "unavailable", "match"],
]) {
  test(
    kind + " reads both accounts at or above the caller's minimum slot",
    async () => {
      const options = { expectedMint: bundle.mint };
      const calls = [];
      const rpc = transport(calls, evidence);
      rpc.minimumSlot = evidence.accounts.context.slot - 1;
      const result = await observeProjectAuthority(bundle, options, rpc);
      assert.deepEqual(
        result,
        compareProjectAuthorityObservation(
          bundle,
          options,
          evidence,
          rpc.minimumSlot,
        ),
      );
      assert.equal(result.status, status);
      assert.equal(result.signedSplitStatus, split);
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
            method: "getMultipleAccounts",
            params: [
              evidence.addresses,
              {
                commitment: "finalized",
                encoding: "base64",
                minContextSlot: rpc.minimumSlot,
              },
            ],
          },
        ],
      );
      for (const { url, init } of calls) {
        assert.equal(url, endpoint);
        assert.equal(init.method, "POST");
        assert.equal(init.credentials, "omit");
        assert.equal(init.redirect, "error");
        assert.equal(init.referrerPolicy, "no-referrer");
        assert.equal(init.cache, "no-store");
        assert.ok(init.signal instanceof AbortSignal);
      }
    },
  );
}

test("bad pins and shorter, divergent or invalid histories never reach the RPC", async () => {
  const calls = [];
  const rpc = transport(calls);
  const { checkpoint } = verifyProjectHistory(registration, pins);
  const other = "a".repeat(64);
  for (const options of [
    { expectedMint: launch.mint },
    { ...pins, checkpoint: { ...checkpoint, sequence: 1, headHash: other } },
    {
      ...pins,
      checkpoint: { ...checkpoint, firstHash: other, headHash: other },
    },
  ])
    await assert.rejects(
      observeProjectAuthority(registration, options, rpc),
      failure,
    );
  await assert.rejects(
    observeProjectAuthority({ ...registration, rows: [] }, pins, rpc),
    failure,
  );
  assert.equal(calls.length, 0);
});

test("require an explicit public origin and a positive, safe integer slot before either read", async () => {
  const calls = [];
  for (const override of [
    ...[undefined, 0, -1, 1.5, "1", NaN, Number.MAX_SAFE_INTEGER + 1].map(
      (minimumSlot) => ({ minimumSlot }),
    ),
    ...[
      undefined,
      "https://localhost",
      endpoint + "/?private",
      endpoint + ".example",
    ].map((endpoint) => ({ endpoint })),
  ]) {
    await assert.rejects(
      observeProjectAuthority(registration, pins, {
        ...transport(calls),
        ...override,
      }),
      failure,
    );
  }
  assert.equal(calls.length, 0);
});

test("no getter may swap an endpoint, reader or slot between validation and use", async () => {
  const calls = [];
  let invoked = false;
  for (const key of ["minimumSlot", "endpoint", "fetchImpl"]) {
    const rpc = transport(calls);
    const value = rpc[key];
    Object.defineProperty(rpc, key, {
      get() {
        invoked = true;
        return value;
      },
    });
    await assert.rejects(
      observeProjectAuthority(registration, pins, rpc),
      failure,
    );
  }
  assert.equal(invoked, false);
  assert.equal(calls.length, 0);
});

test("a changed pin fails and a lowered slot cannot admit a stale reply mid-request", async () => {
  const options = { ...pins };
  const pending = observeProjectAuthority(registration, options, transport([]));
  options.expectedCreator = registration.rows[0].record.payload.wallet;
  await assert.rejects(pending, failure);

  const calls = [];
  const rpc = transport(calls);
  rpc.minimumSlot++;
  const stale = observeProjectAuthority(registration, pins, rpc);
  rpc.minimumSlot = 1;
  await assert.rejects(stale, failure);
  assert.equal(calls[1].request.params[1].minContextSlot, minimumSlot + 1);
});

test("wrong cluster, provider errors, redirects and oversized account bodies fail without retries or disclosures", async () => {
  const calls = [];
  await assert.rejects(
    observeProjectAuthority(
      registration,
      pins,
      transport(calls, { ...direct, genesisHash: "wrong cluster" }),
    ),
    failure,
  );
  assert.equal(calls.length, 1);
  for (const corrupt of [
    () => {
      throw Error("private transport error");
    },
    () => Response.redirect("https://private.example"),
    () => reply("wrong-id", direct.accounts),
    (id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        error: "private error",
        result: direct.accounts,
      }),
    (id) => reply(id, null),
    (id) => reply(id, { ...direct.accounts, value: [] }),
    (id) =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id, result: direct.accounts }) +
          " ".repeat(32 * 1024),
        { headers: { "content-type": "application/json" } },
      ),
  ]) {
    let requests = 0;
    const fetchImpl = async (_, init) => {
      requests++;
      const { id } = JSON.parse(init.body);
      return requests === 1 ? reply(id, direct.genesisHash) : corrupt(id);
    };
    await assert.rejects(
      observeProjectAuthority(registration, pins, {
        endpoint,
        minimumSlot,
        fetchImpl,
      }),
      failure,
    );
    assert.equal(requests, 2);
  }
});

test("the account read shares the genesis deadline even if the transport stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const second = Promise.withResolvers();
  const fetchImpl = (_, init) => {
    const { id, method } = JSON.parse(init.body);
    if (method === "getGenesisHash") return reply(id, direct.genesisHash);
    second.resolve(init.signal);
    return new Promise(() => {});
  };
  const pending = observeProjectAuthority(registration, pins, {
    endpoint,
    minimumSlot,
    fetchImpl,
  });
  t.mock.timers.tick(9500);
  const signal = await second.promise;
  t.mock.timers.tick(501);
  await assert.rejects(pending, failure);
  assert.equal(signal.aborted, true);
});

for (const [kind, bundle, evidence] of [
  ["registered", registration, direct],
  ["launched", launch, shared],
]) {
  test(
    kind + " authority requires the same explicit pins even with a checkpoint",
    async () => {
      const expectedMint = bundle.mint;
      const { checkpoint } = verifyProjectHistory(bundle, { expectedMint });
      for (const field of ["expectedCreator", "initialFingerprint"]) {
        const pin =
          field === "expectedCreator"
            ? checkpoint.creator
            : checkpoint.initialFingerprint;
        for (const remove of [true, false]) {
          const options = { expectedMint, checkpoint };
          if (remove) options[field] = pin;
          const calls = [];
          const rpc = transport(calls, evidence);
          const pending = observeProjectAuthority(bundle, options, rpc);
          if (remove) delete options[field];
          else options[field] = pin;
          await assert.rejects(pending, failure);
          assert.equal(calls.length, 2);
        }
      }
    },
  );

  test(kind + " authority can be prepared before an independent read", () => {
    const expectedMint = bundle.mint;
    const { checkpoint } = verifyProjectHistory(bundle, { expectedMint });
    const options = {
      expectedMint,
      checkpoint,
      initialFingerprint: checkpoint.initialFingerprint.toUpperCase(),
    };
    const copy = structuredClone(bundle);
    copy.snapshot = {
      toJSON() {
        throw Error("unexpected serialization");
      },
    };
    const prepared = prepareProjectAuthorityObservation(
      copy,
      options,
      minimumSlot,
    );
    assert.ok(Object.isFrozen(prepared) && Object.isFrozen(prepared.addresses));
    assert.deepEqual(JSON.parse(JSON.stringify(prepared)), {
      addresses: evidence.addresses,
      minimumSlot,
    });
    options.initialFingerprint = checkpoint.initialFingerprint;
    copy.snapshot = null;
    assert.deepEqual(
      prepared.compare(evidence),
      compareProjectAuthorityObservation(
        bundle,
        options,
        evidence,
        minimumSlot,
      ),
    );
    for (const changed of [
      { ...evidence, addresses: [...evidence.addresses].reverse() },
      { ...evidence, genesisHash: "wrong" },
      {
        ...evidence,
        accounts: { ...evidence.accounts, context: { slot: minimumSlot - 1 } },
      },
    ])
      assert.throws(() => prepared.compare(changed), /Could not compare/);
    if (kind === "launched") {
      copy.rows[0].proof.execution.meta.fee++;
      assert.ok(verifyProjectHistory(copy, options).checkpoint);
      assert.throws(() => prepared.compare(evidence), /Could not compare/);
      copy.rows[0].proof.execution.meta.fee--;
    }
    delete options.initialFingerprint;
    assert.throws(() => prepared.compare(evidence), /Could not compare/);
  });
}

test("authority preparation rejects invalid floors, bad pins and changed projects", () => {
  for (const floor of [
    0,
    -1,
    1.1,
    Number.MAX_SAFE_INTEGER + 1,
    "1",
    undefined,
  ]) {
    assert.throws(
      () => prepareProjectAuthorityObservation(registration, pins, floor),
      /Could not prepare/,
    );
  }
  const { checkpoint } = verifyProjectHistory(registration, pins);
  assert.throws(
    () =>
      prepareProjectAuthorityObservation(
        registration,
        {
          ...pins,
          checkpoint: {
            ...checkpoint,
            headHash: "0".repeat(64),
            firstHash: "0".repeat(64),
          },
        },
        minimumSlot,
      ),
    /Could not prepare/,
  );
  const original = structuredClone(registration);
  const options = { ...pins };
  const prepared = prepareProjectAuthorityObservation(
    original,
    options,
    minimumSlot,
  );
  Object.assign(original, launch);
  options.expectedMint = launch.mint;
  assert.equal(
    compareProjectAuthorityObservation(original, options, shared, minimumSlot)
      .signedSplitStatus,
    "match",
  );
  assert.throws(() => prepared.compare(shared), /Could not compare/);
});
