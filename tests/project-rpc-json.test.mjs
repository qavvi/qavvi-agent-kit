import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import {
  observeProjectAuthority,
  observeProjectLaunch,
} from "../examples/solana/project-observation.mjs";
import { verifyProjectHistory } from "../src/project-history.mjs";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      new URL(`./fixtures/project-${name}.json`, import.meta.url),
      "utf8",
    ),
  );
const { export: launch, evidence } = fixture("mainnet-observation");
const registration = fixture("qavvi");
const authority = fixture("authority-direct").accounts;
const sponsored = fixture("launch-profiles")[1];

beforeEach((t) => {
  const blocked = t.mock.method(globalThis, "fetch", () => {
    throw Error("Unexpected fetch");
  });
  t.after(() => assert.equal(blocked.mock.callCount(), 0));
});

// Mutate only the raw transport text. Response.json() would discard the
// duplicate fields and round the numbers before they reached either reader.
async function exercise(bundle, edit, { genesis = false, valid = false } = {}) {
  const accounts = bundle === registration;
  const method = accounts ? "getMultipleAccounts" : "getTransaction";
  const payload = accounts
    ? authority
    : bundle === launch
      ? evidence.transaction
      : sponsored.rows[0].proof.execution;
  const pins = { expectedMint: bundle.mint };
  pins.checkpoint = structuredClone(
    verifyProjectHistory(bundle, pins).checkpoint,
  );
  const original = structuredClone(pins);
  const calls = [];
  let changed = false;
  const transport = {
    endpoint: "https://api.mainnet-beta.solana.com",
    async fetchImpl(_, init) {
      const { id, method } = JSON.parse(init.body);
      calls.push(method);
      const first = method === "getGenesisHash";
      const clean = JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: first ? evidence.genesisHash : payload,
      });
      const text = first === genesis ? edit(clean) : clean;
      changed ||= text !== clean;
      return new Response(text, {
        headers: { "content-type": "application/json" },
      });
    },
  };
  if (accounts) transport.minimumSlot = authority.context.slot;
  const observe = accounts ? observeProjectAuthority : observeProjectLaunch;
  const pending = observe(bundle, pins, transport);
  if (valid) {
    const result = await pending;
    assert.equal(result.slot, accounts ? payload.context.slot : payload.slot);
    assert.doesNotMatch(JSON.stringify(result), /private-marker/);
  } else {
    await assert.rejects(pending, {
      message: accounts
        ? "Could not compare project authority with the public RPC."
        : "Could not corroborate the project launch with the public RPC.",
    });
  }
  assert.ok(changed);
  assert.deepEqual(pins, original);
  assert.deepEqual(
    calls,
    genesis && !valid ? ["getGenesisHash"] : ["getGenesisHash", method],
  );
}

for (const [kind, bundle] of [
  ["launch", launch],
  ["authority", registration],
]) {
  test(`${kind} stops after an ambiguous genesis response`, async () => {
    await exercise(
      bundle,
      (text) =>
        text.replace(
          '"result":',
          String.raw`"re\u0073ult":"private-marker","result":`,
        ),
      { genesis: true },
    );
  });
  test(`${kind} rejects duplicate members at any depth and rounded slots`, async () => {
    for (const edit of [
      (text) => text.replace('"result":', '"result":null,"result":'),
      (text) => text.replace('"slot":', String.raw`"s\u006cot":1,"slot":`),
      (text) => text.replace('"slot":', '"slot":1,"slot":'),
      (text) => text.replace(/"slot":\d+/, "$&.0000000000001"),
      (text) => text.replace('"id":', '"extra":[{"k":1,"k":2}],"id":'),
      (text) =>
        text.replace(
          '"id":',
          '"extra":' + "[".repeat(40) + "0" + "]".repeat(40) + ',"id":',
        ),
    ])
      await exercise(bundle, edit);
  });
  test(`${kind} allows escaped fields, punctuation in strings and unrelated numeric metadata`, async () => {
    const extra = JSON.stringify({
      log: 'private-marker " : { [ ] } \\',
      nested: [{ slot: 1 }, { slot: 2 }],
    });
    await exercise(
      bundle,
      (text) =>
        text
          .replace('"id":', `"metadata":${extra},"id":`)
          .replace(
            '"slot":',
            String.raw`"rentEpoch":18446744073709551615,"uiAmount":0.52,"s\u006cot":`,
          ),
      { valid: true },
    );
  });
}

test("fee, packet version and account space must be exact integers", async () => {
  for (const edit of [
    (text) => text.replace('"fee":10000', '"fee":10000.0000000000001'),
    (text) => text.replace('"version":0', '"version":1e-999'),
    (text) => text.replace('"version":0', '"version":-0'),
    (text) => text.replace('"fee":', '"fee":1,"fee":'),
  ])
    await exercise(launch, edit);
  await exercise(registration, (text) =>
    text.replace('"space":206', '"space":206.000000000000001'),
  );
});

test("both sponsored balance vectors require exact lamport values", async () => {
  for (const field of ["preBalances", "postBalances"]) {
    const value = sponsored.rows[0].proof.execution.meta[field][0];
    const prefix = `"${field}":[${value}`;
    await exercise(sponsored, (text) =>
      text.replace(prefix, prefix + ".00000000001"),
    );
  }
});
