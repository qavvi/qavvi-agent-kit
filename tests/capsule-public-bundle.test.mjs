import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import dcap from "@phala/dcap-qvl";
import {
  createPublicPaymentBundle,
  verifyPublicPaymentBundle,
} from "qavvi-agent-kit/solana/public-payment";

const expectedSignature =
  "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF";
const example = (name) => readFileSync(
  new URL(`../examples/solana/public-payment/${name}.json`, import.meta.url),
);
const record = example("record");
const audit = example("audit");
const reference = example("reference");
const other = JSON.parse(record).block.signatures[0];
const { capsule } = JSON.parse(audit);
const json = (value) => Buffer.from(JSON.stringify(value));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const base64 = (bytes) => bytes.toString("base64");

// Match the relay's byte arrays. The historical sample's validity window
// ended before the public audit, so the real DCAP verifier must reject it.
const sample = JSON.parse(
  readFileSync(new URL("./fixtures/capsule-tdx.json", import.meta.url)),
).collateral;
for (const name of ["root_ca_crl", "pck_crl", "tcb_info_signature", "qe_identity_signature"])
  sample[name] = [...Buffer.from(sample[name], "hex")];
const collateral = json({ ...sample, pck_certificate_chain: null });
const envelope = {
  version: "qavvi-public-payment-bundle-v1",
  record: base64(record),
  audit: base64(audit),
  collateral: base64(collateral),
};
const saved = json(envelope);
const bom = Buffer.of(0xef, 0xbb, 0xbf);
const create = (options = {}) =>
  createPublicPaymentBundle({ expectedSignature, record, audit, ...options });
const verify = (bundle = saved, options = {}) =>
  verifyPublicPaymentBundle({ expectedSignature, bundle, expectedSha256: sha256(bundle), ...options });

function edit(bytes, change) {
  const copy = JSON.parse(bytes);
  change(copy);
  return json(copy);
}

// Also check the number of attempts when a network error would be caught.
function network(t, ...replies) {
  const pcs = t.mock.method(dcap, "getCollateralFromPcs", () =>
    assert.fail("Unexpected direct Intel request"),
  );
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const bytes = replies[fetch.mock.callCount()];
    if (!bytes) assert.fail("Unexpected network request");
    return new Response(bytes, { headers: { "content-type": "application/json" } });
  });
  t.after(() => {
    assert.equal(pcs.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), replies.length);
    for (const { arguments: [url, init] } of fetch.mock.calls) {
      assert.equal(url, "https://qavvi.xyz/api/solana/v1/tdx/collateral");
      assert.equal(init.method ?? "GET", "GET");
      assert.equal(init.body, undefined);
      assert.equal(init.credentials, "omit");
      assert.equal(init.cache, "no-store");
      assert.equal(init.referrerPolicy, "no-referrer");
      assert.equal(init.redirect, "error");
    }
  });
  return fetch.mock;
}

// Only substitute the DCAP verdict. The pinned report, wallet signature,
// public challenge and ML-DSA signatures still go through the SDK.
function verdict(t, status = "UpToDate") {
  return t.mock.method(dcap, "verify", (bytes) => ({
    status,
    report: dcap.Quote.parse(bytes).report,
  }));
}

test("bundle captures exact evidence once and replay rechecks it offline at the local clock", async (t) => {
  const requests = network(t, collateral);
  const check = verdict(t);
  const now = Date.parse("2026-12-28T09:00:00Z");
  t.mock.method(Date, "now", () => now);
  const input = { record: Uint8Array.from(record), audit: Buffer.from(audit) };
  const pending = create(input);
  input.record.fill(0);
  input.audit.fill(0);
  const bundle = await pending;
  assert.equal(requests.callCount(), 1);
  assert.ok(Object.isFrozen(bundle));
  assert.deepEqual(bundle, envelope);
  assert.equal(check.mock.callCount(), 1);

  const framed = Buffer.concat([Buffer.of(0xff), json(bundle), Buffer.of(0xff)]);
  const bytes = framed.subarray(1, -1);
  const comparison = Buffer.from(reference);
  const replay = verify(bytes, { reference: comparison });
  bytes.fill(0);
  comparison.fill(0);
  const result = await replay;
  assert.equal(result.bundleSha256, sha256(saved));
  assert.equal(result.recordSha256, sha256(record));
  assert.equal(result.auditSha256, sha256(audit));
  assert.equal(result.collateralSha256, sha256(collateral));
  assert.equal(Object.hasOwn(result, "digestChecked"), false);
  assert.equal(result.referenceChecked, true);
  assert.equal(result.independentSourcesVerified, false);
  assert.equal(result.scope, "archived-post-settlement-audit");
  assert.equal(result.signature, expectedSignature);
  assert.equal(result.network, "mainnet-beta");
  assert.equal(result.messageSha256, "92d1671991b28d941a640878d7baa0d6ca1e8d8f79ae17946aa3019b7c5134bf");
  assert.equal(result.lamports, "47729801");
  assert.equal(result.feeLamports, 5000);
  assert.equal(result.slot, 485853042);
  assert.equal(result.transactionIndex, 7);
  assert.equal(result.statusContextSlot, 486907661);
  assert.equal(result.finalitySource, "archived-solana-rpc");
  assert.equal(result.walletSignature, "Ed25519");
  assert.equal(result.auditSignature, "ML-DSA-65");
  assert.equal(result.commitment, capsule.binding.commitment);
  assert.equal(result.issuedAt, capsule.evidence.receipt.issuedAt);
  assert.equal(result.hardwareVerified, true);
  for (const key of ["authorizesSigning", "authorizesCredit", "consensusVerified", "preSigningReviewVerified"])
    assert.equal(result[key], false);
  for (const value of [result, result.preBalances, result.postBalances])
    assert.ok(Object.isFrozen(value));
  assert.doesNotMatch(JSON.stringify(result), /"publicSalt"|"capsule"|"opening"|"quote"|"collateral"/);

  const newline = Buffer.concat([saved, Buffer.of(10)]);
  const { referenceSha256, referenceDigestChecked, referenceIdenticalBytes, ...base } = result;
  assert.equal(referenceSha256, sha256(reference));
  assert.equal(referenceDigestChecked, false);
  assert.equal(referenceIdenticalBytes, false);
  assert.deepEqual(await verify(newline), {
    ...base,
    bundleSha256: sha256(newline),
    referenceChecked: false,
  });
  assert.equal(check.mock.callCount(), 3);
  for (const { arguments: [quote, endorsements, at] } of check.mock.calls) {
    assert.deepEqual(quote, Buffer.from(capsule.attestation.quote, "base64"));
    assert.deepEqual(endorsements, JSON.parse(collateral));
    assert.equal(at, now / 1000);
  }
});

test("both paths require independent inputs and reject caller-selected trust or endpoints", async (t) => {
  network(t);
  const check = verdict(t);
  for (const options of [
    { expectedSignature: other }, { rpc: "https://example.invalid" },
    { workerPin: capsule.evidence.manifest.fingerprint }, { verifyHardware: () => true },
    { collateral }, { now: capsule.evidence.receipt.issuedAt },
  ]) {
    await assert.rejects(create(options));
    await assert.rejects(verify(saved, options));
  }
  await assert.rejects(createPublicPaymentBundle({ record, audit }));
  await assert.rejects(verifyPublicPaymentBundle({ bundle: saved, expectedSha256: sha256(saved) }));
  await assert.rejects(verifyPublicPaymentBundle({ expectedSignature, bundle: saved }));
  for (const expectedSha256 of [undefined, null, "0".repeat(64), sha256(saved).toUpperCase()])
    await assert.rejects(verify(saved, { expectedSha256 }));
  await assert.rejects(verify(Buffer.concat([saved, Buffer.of(10)]), { expectedSha256: sha256(saved) }));
  assert.equal(check.mock.callCount(), 0);
});

test("even a new digest cannot repair the wallet, audit, quote or block bindings", async (t) => {
  network(t);
  const check = verdict(t);
  for (const [key, bytes] of [
    ["record", Buffer.concat([bom, record])],
    ["record", edit(record, ({ transaction }) => {
      const wire = Buffer.from(transaction.transaction[0], "base64");
      wire[166] ^= 1; // Signed recent blockhash.
      transaction.transaction[0] = base64(wire);
    })],
    ["record", edit(record, (r) => r.transaction.meta.postBalances[1]++)],
    ["record", edit(record, (r) => r.status.value[0].confirmationStatus = "confirmed")],
    ["audit", edit(audit, (a) => a.signature = other)],
    ["audit", edit(audit, (a) => a.slot++)],
    ["audit", edit(audit, (a) => a.transactionIndex++)],
    ["audit", edit(audit, (a) => a.publicSalt = "0".repeat(64))],
    ["audit", edit(audit, (a) => a.capsule.evidence.receipt.issuedAt++)],
    ["audit", edit(audit, (a) => {
      const receipt = a.capsule.evidence.receipt;
      const signature = Buffer.from(receipt.signature, "base64");
      signature[0] ^= 1;
      receipt.signature = base64(signature);
    })],
    ["audit", edit(audit, (a) => a.capsule.binding.commitment = "0".repeat(64))],
    ["audit", edit(audit, (a) => {
      const quote = Buffer.from(a.capsule.attestation.quote, "base64");
      quote[184] ^= 1; // MRTD in the archived v4 report.
      a.capsule.attestation.quote = base64(quote);
    })],
  ]) {
    await assert.rejects(create({ [key]: bytes }));
    await assert.rejects(verify(json({ ...envelope, [key]: base64(bytes) })));
  }
  // A matching blockhash edit still changes the public challenge.
  const blockhash = JSON.parse(record).genesisHash;
  const relocated = edit(record, (r) => r.block.blockhash = blockhash);
  const relabeled = edit(audit, (a) => a.blockhash = blockhash);
  await assert.rejects(create({ record: relocated, audit: relabeled }));
  await assert.rejects(verify(json({ ...envelope, record: base64(relocated), audit: base64(relabeled) })));
  assert.equal(check.mock.callCount(), 0);
});

test("reference pins cover the original byte view and expose repeated evidence", async (t) => {
  network(t);
  verdict(t);
  const framed = Buffer.concat([Buffer.of(0xff), reference, Buffer.of(0xff)]);
  const expectedReferenceSha256 = sha256(reference);
  const pending = verify(saved, { reference: framed.subarray(1, -1), expectedReferenceSha256 });
  framed.fill(0);
  const report = await pending;
  assert.equal(report.referenceSha256, expectedReferenceSha256);
  assert.equal(report.referenceChecked, true);
  assert.equal(report.referenceDigestChecked, true);
  assert.equal(report.referenceIdenticalBytes, false);
  assert.equal(report.independentSourcesVerified, false);

  for (const alternative of [
    record,
    Buffer.concat([reference, Buffer.of(10)]),
    edit(reference, (r) => r.status.context.slot++),
  ]) {
    await assert.rejects(verify(saved, { reference: alternative, expectedReferenceSha256 }));
    const result = await verify(saved, {
      reference: alternative, expectedReferenceSha256: sha256(alternative),
    });
    assert.equal(result.referenceIdenticalBytes, alternative === record);
    assert.equal(result.independentSourcesVerified, false);
  }
});

test("reference pins require a file and cannot replace transfer checks", async (t) => {
  network(t);
  const check = verdict(t);
  const pin = sha256(reference);
  await assert.rejects(verify(saved, { expectedReferenceSha256: pin }));
  for (const expectedReferenceSha256 of [undefined, null, "", pin.slice(1), pin.toUpperCase(), sha256(saved)])
    await assert.rejects(verify(saved, { reference, expectedReferenceSha256 }));
  const options = { expectedSignature, bundle: saved, expectedSha256: sha256(saved), reference };
  const getter = t.mock.fn(() => pin);
  Object.defineProperty(options, "expectedReferenceSha256", { get: getter, enumerable: true });
  await assert.rejects(verifyPublicPaymentBundle(options));
  assert.equal(getter.mock.callCount(), 0);
  const changed = edit(reference, ({ transaction: { meta } }) => {
    meta.preBalances[0]++;
    meta.postBalances[0]++;
  });
  await assert.rejects(verify(saved, { reference: changed, expectedReferenceSha256: sha256(changed) }));
  assert.equal(check.mock.callCount(), 0);
});

test("reference checks include ordered neighbors and absolute balances", async (t) => {
  network(t);
  verdict(t);
  for (const changed of [
    edit(reference, ({ block }) => {
      const s = block.signatures;
      [s[0], s[1]] = [s[1], s[0]];
    }),
    edit(reference, ({ transaction: { meta } }) => {
      meta.preBalances[0]++;
      meta.postBalances[0]++;
    }),
    Buffer.from("null"),
    Buffer.concat([bom, reference]),
    undefined,
  ]) await assert.rejects(verify(saved, { reference: changed }));
});

test("bundle and embedded data reject ambiguous encodings and extra fields", async (t) => {
  network(t);
  const check = verdict(t);
  for (const bytes of [
    json({ ...envelope, authorizesCredit: true }),
    Buffer.concat([bom, saved]),
    Buffer.from(saved.toString().replace('"audit":', '"aud\\u0069t":"",$&')),
  ]) await assert.rejects(verify(bytes));
  for (const bytes of [
    Buffer.concat([bom, audit]),
    Buffer.from(audit.toString().replace('"slot":', '"sl\\u006ft":0,$&')),
    Buffer.from(audit.toString().replace(/"issuedAt":\d+/, "$&.00000000001")),
    Buffer.from(audit.toString().padEnd(65537)),
    edit(audit, (a) => a.opening = a.publicSalt),
  ]) {
    await assert.rejects(create({ audit: bytes }));
    await assert.rejects(verify(json({ ...envelope, audit: base64(bytes) })));
  }
  assert.equal(check.mock.callCount(), 0);
});

test("untrusted relay or archived collateral must pass the same checks before DCAP", async (t) => {
  function redacted(error) {
    assert.doesNotMatch(error.message, /private-provider-content|alternate|SyntaxError/);
    assert.equal(error.cause, undefined);
    return true;
  }
  const malformed = [
    Buffer.concat([bom, collateral]),
    Buffer.from(collateral.toString().replace('"pck_crl":', '"pck_crl":[],$&')),
    Buffer.from(collateral.toString().replace(/"pck_crl":\[\d+/, "$&.00000000000000001")),
    edit(collateral, (c) => c.url = "private-provider-content"),
    edit(collateral, (c) => c.pck_certificate_chain = "alternate"),
  ];
  const requests = network(t, ...malformed);
  const check = verdict(t);
  for (const [index, bytes] of malformed.entries()) {
    await assert.rejects(create(), redacted);
    assert.equal(requests.callCount(), index + 1);
    await assert.rejects(verify(json({ ...envelope, collateral: base64(bytes) })), redacted);
  }
  assert.equal(check.mock.callCount(), 0);
});

test("real DCAP rejects stale collateral on both paths without a fallback or retry", async (t) => {
  network(t, collateral);
  t.mock.method(Date, "now", () => Date.parse("2026-12-28T09:00:00Z"));
  const check = t.mock.method(dcap, "verify");
  await assert.rejects(create());
  await assert.rejects(verify());
  assert.equal(check.mock.callCount(), 2);
});

test("an unacceptable Intel status cannot produce an affirmative result", async (t) => {
  network(t, collateral);
  const check = verdict(t, "OutOfDate");
  await assert.rejects(create());
  await assert.rejects(verify());
  assert.equal(check.mock.callCount(), 2);
});

// Opt in with a local copy of the public relay response while it is valid.
// No requests leave this test process, even when testing the real verifier.
if (process.env.QAVVI_TEST_COLLATERAL) {
  test("local Intel collateral verifies the mainnet audit until damaged or expired", async (t) => {
    const fresh = readFileSync(process.env.QAVVI_TEST_COLLATERAL);
    network(t, fresh);
    const bundle = await create();
    const bytes = json(bundle);
    const result = await verify(bytes, { reference, expectedReferenceSha256: sha256(reference) });
    assert.equal(result.hardwareVerified, true);
    assert.equal(result.referenceChecked, true);
    assert.equal(result.referenceDigestChecked, true);
    const damaged = edit(fresh, (c) => c.tcb_info_signature[0] ^= 1);
    await assert.rejects(verify(json({ ...bundle, collateral: base64(damaged) })));
    t.mock.method(Date, "now", () => Date.parse("2040-01-01T00:00:00Z"));
    await assert.rejects(verify(bytes));
  });
}

test("invoice bounds apply before the hardware check with or without a pinned reference", async (t) => {
  network(t);
  const expectedSolTransfer = {
    sender: "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
    recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
    lamports: "47729801",
  };
  const { slot } = JSON.parse(record).transaction;
  const bounds = { firstSlot: slot, lastSlot: slot };
  await assert.rejects(verify(saved, { expectedSolTransfer, paymentSlotWindow: bounds }));
  const check = verdict(t);
  for (const pins of [{}, { reference, expectedReferenceSha256: sha256(reference) }]) {
    const paymentSlotWindow = { ...bounds };
    const input = { ...pins, expectedSolTransfer, paymentSlotWindow };
    const pending = verify(saved, input);
    paymentSlotWindow.firstSlot++;
    paymentSlotWindow.lastSlot++;
    const result = await pending;
    assert.equal(result.reportedSlotInWindow, true);
    assert.equal(result.solTransferMatched, true);
    assert.equal(result.hardwareVerified, true);
    assert.equal(result.authorizesCredit, false);
    await assert.rejects(verify(saved, input));
    await assert.rejects(verify(saved, { ...pins, paymentSlotWindow: bounds }));
    await assert.rejects(verify(saved, { ...input, paymentSlotWindow: undefined }));
  }
  assert.equal(check.mock.callCount(), 2);
});

test("the local order is captured before audit verification and cannot replace it", async (t) => {
  network(t);
  const expectedSolTransfer = {
    sender: "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
    recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
    lamports: "47729801",
  };
  // A matching order does not rescue stale Intel evidence.
  await assert.rejects(verify(saved, { expectedSolTransfer }));
  const check = verdict(t);
  const options = { expectedSolTransfer, reference, expectedReferenceSha256: sha256(reference) };
  const pending = verify(saved, options);
  expectedSolTransfer.lamports = "47729802";
  const report = await pending;
  assert.equal(report.solTransferMatched, true);
  assert.equal(report.referenceDigestChecked, true);
  assert.equal(report.preSigningReviewVerified, false);
  assert.equal(report.authorizesCredit, false);
  assert.equal(report.consensusVerified, false);
  await assert.rejects(verify(saved, options));
  await assert.rejects(verify(saved, { expectedSolTransfer }));
  await assert.rejects(verify(saved, { expectedSolTransfer: undefined }));
  assert.equal(check.mock.callCount(), 1);
});
