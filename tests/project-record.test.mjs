import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  projectKeyFingerprint,
  verifyProjectRecord,
} from "../src/project-record.mjs";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/project-" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
const { rows } = fixture("history");
const profiles = [fixture("launch"), ...fixture("launch-profiles")].map(
  ({ rows }) => rows[0],
);
const [registration, update, rotation, longUpdate, payment] = rows.map(
  ({ record }) => record,
);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const base64 = (bytes) => Buffer.from(bytes).toString("base64");
const reverse = (obj) => Object.fromEntries(Object.entries(obj).reverse());

test("v1 hashes survive field reordering and verified data is an immutable copy", () => {
  for (const { record, hash } of [...rows, ...profiles]) {
    const payload = reverse(record.payload);
    const result = verifyProjectRecord({ ...reverse(record), payload });
    assert.equal(result.hash, hash);
    assert.equal(result.publicKey, record.publicKey);
    assert.equal(
      result.fingerprint,
      digest(Buffer.from(record.publicKey, "base64")),
    );
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.payload));
    payload.mint = "changed";
    assert.deepEqual(result.payload, record.payload);
    assert.deepEqual(Object.keys(result.payload), Object.keys(payload).sort());
  }
});

test("both signatures cover the entire payload, including fields outside the preview", () => {
  const other = fixture("alternate").record;
  verifyProjectRecord(other);
  assert.equal(other.publicKey, update.publicKey);
  assert.equal(other.payload.wallet, update.payload.wallet);
  for (const name of ["signature", "walletSignature"]) {
    assert.throws(
      () => verifyProjectRecord({ ...update, [name]: other[name] }),
      /signature/,
    );
  }
  const text = [...longUpdate.payload.text];
  assert.ok(text.length > 160 && text[159].length === 2);
  for (const [record, change] of [
    [longUpdate, { text: text.slice(0, -1).join("") + "!" }],
    [registration, { description: registration.payload.description + "!" }],
    [
      rotation,
      {
        nextKey: profiles[0].record.publicKey,
        nextFingerprint: projectKeyFingerprint(profiles[0].record.publicKey),
      },
    ],
  ]) {
    assert.throws(
      () =>
        verifyProjectRecord({
          ...record,
          payload: { ...record.payload, ...change },
        }),
      /signature/,
    );
  }
});

test("key and signature encodings must be canonical even when decoded bytes agree", () => {
  for (const name of ["publicKey", "signature", "walletSignature"]) {
    const value = update[name];
    const invalid = [value + "\n", value.slice(1), value + "AAAA"];
    if (value.endsWith("=")) {
      // Change only unused padding bits. Node's permissive decoder ignores them.
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const end = value.indexOf("=") - 1;
      const alias =
        value.slice(0, end) +
        alphabet[alphabet.indexOf(value[end]) + 1] +
        value.slice(end + 1);
      assert.deepEqual(
        Buffer.from(alias, "base64"),
        Buffer.from(value, "base64"),
      );
      invalid.push(alias);
    }
    for (const changed of invalid) {
      assert.throws(() => verifyProjectRecord({ ...update, [name]: changed }));
      if (name === "publicKey")
        assert.throws(() => projectKeyFingerprint(changed));
    }
  }
});

test("the envelope and each kind admit only their own plain data fields", () => {
  for (const { record } of [...rows, ...profiles]) {
    for (const name of Object.keys(record.payload)) {
      const payload = { ...record.payload };
      delete payload[name];
      assert.throws(() => verifyProjectRecord({ ...record, payload }));
    }
    assert.throws(() => verifyProjectRecord({ ...record, format: "v2" }));
    assert.throws(() =>
      verifyProjectRecord({
        ...record,
        payload: { ...record.payload, extra: "" },
      }),
    );
  }
  let reads = 0;
  for (const name of ["signature", "text"]) {
    const record = structuredClone(update);
    Object.defineProperty(name === "text" ? record.payload : record, name, {
      enumerable: true,
      get() {
        reads++;
      },
    });
    assert.throws(() => verifyProjectRecord(record));
  }
  assert.equal(reads, 0);
  for (const payload of [
    Object.create(update.payload),
    Object.defineProperty({ ...update.payload }, "hidden", { value: 0 }),
    { ...update.payload, [Symbol()]: true },
    { ...update.payload, text: { toJSON: () => update.payload.text } },
    ...["vault", "toString", "__proto__", "update.v2"].map((kind) => ({
      ...update.payload,
      kind,
    })),
  ])
    assert.throws(() => verifyProjectRecord({ ...update, payload }));
});

// Construct fresh signed counterexamples without using the production formatter.
// Each test supplies the exact v1 lines for its short, synthetic messages.
function issuer(t) {
  const creator = ed25519.keygen();
  const project = ml_dsa65.keygen();
  t.after(() => {
    creator.secretKey.fill(0);
    project.secretKey.fill(0);
  });
  const wallet = bs58.encode(creator.publicKey);
  const publicKey = base64(project.publicKey);
  const fingerprint = digest(project.publicKey);
  function sign(payload, intent, lines) {
    const canonical = JSON.stringify(payload, Object.keys(payload).sort());
    const body = digest('["qavvi.launchpad.payload.v1",' + canonical + "]");
    const message = Buffer.from(
      [
        "launchpad.qavvi.xyz | Solana mainnet | Public record v1",
        intent,
        "This message does not submit a transaction.",
        "Token mint " + payload.mint,
        "Creator wallet " + payload.wallet,
        ...lines,
        'Created "' + payload.createdAt + '"',
        ...(payload.previous
          ? ['Previous record "' + payload.previous + '"']
          : []),
        "ML-DSA-65 key SHA-256 " + fingerprint,
        "Payload SHA-256 " + body,
      ].join("\n"),
    );
    return {
      publicKey,
      payload,
      walletSignature: base64(ed25519.sign(message, creator.secretKey)),
      signature: base64(ml_dsa65.sign(message, project.secretKey)),
    };
  }
  return { wallet, publicKey, fingerprint, sign };
}

test("both signers must endorse the registration intent and the creator must control the treasury", (t) => {
  const { wallet, sign } = issuer(t);
  const issue = (change, intent = "Register an existing token") => {
    const p = {
      ...registration.payload,
      wallet,
      treasury: wallet,
      website: "",
      ...change,
    };
    return sign(p, intent, [
      "Project " + JSON.stringify(p.name),
      "Symbol " + JSON.stringify(p.symbol),
      "Treasury " + JSON.stringify(p.treasury),
    ]);
  };
  assert.equal(verifyProjectRecord(issue()).payload.wallet, wallet);
  assert.throws(
    () => verifyProjectRecord(issue({}, "Publish a token launch record")),
    /signature/,
  );
  const other = registration.payload.wallet;
  assert.throws(
    () => verifyProjectRecord(issue({ wallet: other, treasury: other })),
    /signature/,
  );
  for (const change of [
    { treasury: other },
    { name: "é".repeat(17) },
    { symbol: "bad" },
    { description: "hide\u202econtent" },
    { imageHash: "a".repeat(64) },
    { createdAt: "2026-02-30T00:00:00.000Z" },
    { createdAt: "2026-02-01T00:00:00Z" },
    { previous: rows[0].hash },
    { verified: "yes" },
  ])
    assert.throws(() => verifyProjectRecord(issue(change)), /Invalid Qavvi/);
});

test("a signed rotation commits to a distinct key and its exact fingerprint", (t) => {
  const { wallet, publicKey, fingerprint, sign } = issuer(t);
  const issue = (change) => {
    const p = { ...rotation.payload, wallet, ...change };
    return sign(p, "Replace the project signing key", [
      'New key SHA-256 "' + p.nextFingerprint + '"',
    ]);
  };
  const result = verifyProjectRecord(issue());
  assert.equal(result.fingerprint, fingerprint);
  assert.equal(
    result.payload.nextFingerprint,
    projectKeyFingerprint(result.payload.nextKey),
  );
  for (const change of [
    { nextKey: publicKey, nextFingerprint: fingerprint },
    { nextFingerprint: fingerprint },
    { nextKey: registration.publicKey },
    { previous: null },
  ])
    assert.throws(() => verifyProjectRecord(issue(change)), /Invalid Qavvi/);
});

test("freshly signed treasury records enforce positive canonical amounts and the open expiry interval", (t) => {
  const { wallet, sign } = issuer(t);
  const start = Date.parse(payment.payload.createdAt);
  const issue = (change) => {
    const p = { ...payment.payload, wallet, ...change };
    return sign(p, "Approve a treasury payment record", [
      'Recipient "' + p.recipient + '"',
      'Amount in lamports "' + p.lamports + '"',
      'Network fee in lamports "' + p.feeLamports + '"',
      'Approval expiry in Unix milliseconds "' + p.expiresAt + '"',
      "Expires at " + new Date(p.expiresAt).toISOString(),
      'Transaction message SHA-256 "' + p.messageHash + '"',
      'Receipt SHA-256 "' + p.receiptHash + '"',
    ]);
  };
  for (const expiresAt of [start + 1, start + 599999]) {
    assert.equal(
      verifyProjectRecord(issue({ expiresAt })).payload.expiresAt,
      expiresAt,
    );
  }
  for (const change of [
    { expiresAt: start },
    { expiresAt: start + 600000 },
    { recipient: wallet },
    { lamports: "01" },
    { lamports: "9007199254740992" },
    { feeLamports: "0" },
    { feeLamports: "10000000000000" },
    { messageHash: "F".repeat(64) },
    { receiptHash: "a".repeat(63) },
  ])
    assert.throws(
      () => verifyProjectRecord(issue(change)),
      /Invalid Qavvi|u64/,
    );
});

test("signed updates allow multiline text and exclude unsafe links, ambiguous values and malformed parents", (t) => {
  const { wallet, sign } = issuer(t);
  const issue = (change) => {
    const p = {
      ...update.payload,
      wallet,
      text: 'First line\n"Second line"',
      ...change,
    };
    return sign(p, "Publish a project update", [
      "Update " + JSON.stringify(p.text),
      "Website " + JSON.stringify(p.website),
    ]);
  };
  assert.equal(
    verifyProjectRecord(issue()).payload.website,
    update.payload.website,
  );
  for (const change of [
    { website: "http://example.org/" },
    { website: "https://public.example@external.example/" },
    { website: "https://example.org\\path" },
    { text: "   \n" },
    { text: "unpaired\ud800" },
    { text: "hidden\u0000text" },
    { previous: "A".repeat(64) },
    { previous: null },
  ])
    assert.throws(() => verifyProjectRecord(issue(change)), /Invalid Qavvi/);
});

test("launch fields enforce the pinned recipients, budget limits and mutually exclusive funding modes before signature verification", () => {
  const profile = (filter) =>
    profiles.find(({ record }) => filter(record.payload)).record;
  const split = profile((p) => p.feeWallet);
  const legacy = profile((p) => p.sponsor && !p.feeWallet);
  const sponsored = profile((p) => p.sponsor && p.feeWallet);
  const buy = profile((p) => p.buyRecipient);
  const { wallet } = registration.payload;
  for (const [record, change] of [
    [split, { feeWallet: wallet }],
    [split, { feeTable: wallet }],
    [legacy, { sponsorLamports: 3_500_001 }],
    [sponsored, { sponsorLamports: 6_500_001 }],
    [sponsored, { sponsor: sponsored.payload.wallet }],
    [buy, { buyRecipient: wallet }],
    [buy, { buyLamports: "10000000001" }],
    [buy, { buyMinTokens: "1000000000000001" }],
    [buy, { sponsor: wallet, sponsorLamports: 1 }],
  ]) {
    const payload = { ...record.payload, ...change };
    assert.throws(
      () => verifyProjectRecord({ ...record, payload }),
      /Invalid Qavvi/,
    );
  }
});
