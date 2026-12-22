import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  authorityMainnet,
  authorityDevnet,
} from "../src/capsules/authorities.js";
import {
  assembleAuthorityApproval,
  authorityApprovalBytes,
  maxAuthorityApprovalBytes,
  maxAuthorityPolicyBytes,
  maxAuthorityApprovers,
  parseAuthorityApprovalPolicy,
  verifyAuthorityApproval,
} from "../src/capsules/authority-approval.js";
import { createAuthorityLock } from "../src/capsules/authority-lock.js";

const sha = (source) => createHash("sha256").update(source).digest("hex");
const pretty = (value) => JSON.stringify(value, null, 2) + "\n";
const base64 = (bytes) => Buffer.from(bytes).toString("base64");
const fixture = (mint) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/authorities/" + mint + ".json", import.meta.url),
      "utf8",
    ),
  );
function mintLock(row) {
  return createAuthorityLock([row], {
    addresses: [row.address],
    genesisHash: row.genesisHash,
  });
}

const { text, sha256 } = mintLock(fixture("qavvi"));
const pins = {
  sha256,
  genesisHash: authorityMainnet,
  applicationId: "app.wallet/mainnet",
};
const issuedAt = 1800000000;
const metadata = { ...pins, sequence: 8, issuedAt, expiresAt: issuedAt + 3600 };
const bytes = authorityApprovalBytes(text, metadata);

// Only tests act as signers. No serialized secret material or persistent keys.
const keys = Array.from({ length: 3 }, () => ml_dsa65.keygen());
after(() => keys.forEach(({ secretKey }) => secretKey.fill(0)));
function endorse({ publicKey, secretKey }, message = bytes) {
  return {
    publicKeyBase64: base64(publicKey),
    signatureBase64: base64(ml_dsa65.sign(message, secretKey)),
  };
}

const rows = keys.slice(0, 2).map((key) => endorse(key));
const approval = assembleAuthorityApproval(text, metadata, rows);
const publicKeys = keys.map(({ publicKey }) => base64(publicKey));
const policy = {
  ...pins,
  publicKeys,
  threshold: 2,
  minSequence: 8,
  now: issuedAt,
};
const verify = (overrides, source = approval) =>
  verifyAuthorityApproval(text, source, { ...policy, ...overrides });
function edited(change) {
  const copy = JSON.parse(approval);
  change(copy);
  return pretty(copy);
}

test("the signing bytes have a fixed domain, field order, UTF-8 encoding and final LF", () => {
  const expected = {
    format: "qavvi.authority-approval.v1",
    algorithm: "ML-DSA-65",
    purpose: "approve-solana-authority-lock",
    sha256: sha(text),
    genesisHash: authorityMainnet,
    applicationId: "app.wallet/mainnet",
    sequence: 8,
    issuedAt,
    expiresAt: issuedAt + 3600,
  };
  assert.equal(
    new TextDecoder().decode(bytes),
    JSON.stringify(expected) + "\n",
  );
  const reordered = Object.fromEntries(Object.entries(metadata).reverse());
  assert.deepEqual(authorityApprovalBytes(text, reordered), bytes);
  assert.deepEqual(JSON.parse(approval).statement, expected);
  assert.ok(
    approval ===
      assembleAuthorityApproval(text, reordered, [...rows].reverse()),
  );
});

test("a valid quorum returns only public key digests and verifies without querying Solana", () => {
  const ids = keys
    .slice(0, 2)
    .map((key) => sha(key.publicKey))
    .sort();
  for (const publicKey of publicKeys) assert.ok(!approval.includes(publicKey));
  assert.deepEqual(verify({ publicKeys: [...publicKeys].reverse() }), {
    verified: true,
    algorithm: "ML-DSA-65",
    purpose: "approve-solana-authority-lock",
    ...metadata,
    threshold: 2,
    signers: ids,
    consensusVerified: false,
  });
  assert.deepEqual(verify({ threshold: 1, minSequence: 7 }).signers, ids);
});

test("a signature cannot be moved to another independently pinned lock or Solana network", () => {
  assert.throws(
    () => verifyAuthorityApproval(text + "\n", approval, policy),
    /checksum/,
  );
  for (const mint of [
    fixture("usdc"),
    { ...fixture("qavvi"), genesisHash: authorityDevnet },
  ]) {
    const other = mintLock(mint);
    const updated = { sha256: other.sha256, genesisHash: mint.genesisHash };
    const moved = edited(({ statement }) => Object.assign(statement, updated));
    assert.throws(
      () =>
        verifyAuthorityApproval(other.text, moved, { ...policy, ...updated }),
      /signature/,
    );
  }
  assert.throws(
    () =>
      authorityApprovalBytes(text, {
        ...metadata,
        genesisHash: authorityDevnet,
      }),
    /network/,
  );
  assert.throws(
    () =>
      authorityApprovalBytes(text, {
        ...metadata,
        sha256: sha256.toUpperCase(),
      }),
    /checksum/,
  );
});

test("a matching hash alone cannot authorize ambiguous or noncanonical lock encodings", () => {
  const other = JSON.parse(text);
  const { address, fields } = other.entries[0];
  const reversed = Object.fromEntries(Object.entries(fields).reverse());
  for (const candidate of [
    text.trimEnd(),
    text.replace('"slot":', '"slot": 1, "slot":'),
    pretty({ ...other, entries: [{ fields, address }] }),
    pretty({ ...other, entries: [{ address, fields: reversed }] }),
  ]) {
    assert.throws(() =>
      authorityApprovalBytes(candidate, {
        ...metadata,
        sha256: sha(candidate),
      }),
    );
  }
});

test("trust pins, sequence and time come from the verifier", () => {
  for (const config of [
    { applicationId: "app.wallet/staging" },
    { genesisHash: authorityDevnet },
    { sha256: "0".repeat(64) },
    { minSequence: 9 },
    { now: issuedAt - 1 },
    { now: metadata.expiresAt },
    { now: undefined },
  ])
    assert.throws(() => verify(config));
  assert.equal(verify({ now: metadata.expiresAt - 1 }).verified, true);
  for (const field of [
    "sha256",
    "genesisHash",
    "applicationId",
    "publicKeys",
    "threshold",
    "minSequence",
  ]) {
    const missing = { ...policy };
    delete missing[field];
    assert.throws(() => verifyAuthorityApproval(text, approval, missing));
  }
  const realtime = { ...policy };
  delete realtime.now;
  const now = Math.floor(Date.now() / 1000);
  const current = { ...metadata, issuedAt: now - 1, expiresAt: now + 120 };
  const message = authorityApprovalBytes(text, current);
  const signed = assembleAuthorityApproval(
    text,
    current,
    keys.slice(0, 2).map((key) => endorse(key, message)),
  );
  assert.equal(verifyAuthorityApproval(text, signed, realtime).verified, true);
});

test("changes to signed fields fail even when the edited values satisfy policy", () => {
  for (const changed of [
    { applicationId: "different-app" },
    { sequence: 9 },
    { issuedAt: issuedAt - 1 },
    { expiresAt: metadata.expiresAt + 1 },
  ]) {
    const modified = edited(({ statement }) =>
      Object.assign(statement, changed),
    );
    const config = changed.applicationId ? changed : {};
    assert.throws(() => verify(config, modified), /signature/);
    assert.throws(
      () => assembleAuthorityApproval(text, { ...metadata, ...changed }, rows),
      /signature/,
    );
  }
});

test("invalid application identifiers, sequence numbers and time windows fail before signing", () => {
  for (const applicationId of [
    "",
    "/dev",
    "app..prod",
    "App",
    "a_",
    "test\n",
    "💳",
    "a".repeat(97),
    1,
  ]) {
    assert.throws(
      () => authorityApprovalBytes(text, { ...metadata, applicationId }),
      /identifier/,
    );
  }
  for (const value of [
    null,
    "1",
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    for (const key of ["sequence", "issuedAt", "expiresAt"])
      assert.throws(() =>
        authorityApprovalBytes(text, { ...metadata, [key]: value }),
      );
    for (const key of ["threshold", "minSequence", "now"])
      assert.throws(() => verify({ [key]: value }));
  }
  for (const expiresAt of [issuedAt - 1, issuedAt, issuedAt + 31 * 86400 + 1])
    assert.throws(
      () => authorityApprovalBytes(text, { ...metadata, expiresAt }),
      /time window/,
    );
  assert.throws(() =>
    authorityApprovalBytes(text, {
      ...metadata,
      issuedAt: 253402300799,
      expiresAt: 253402300800,
    }),
  );
  assert.ok(
    authorityApprovalBytes(text, {
      ...metadata,
      expiresAt: issuedAt + 31 * 86400,
    }).length > 0,
  );
});

test("approvers must be distinct, allowed and sufficient even above threshold", () => {
  assert.throws(() => verify({ publicKeys: [] }));
  assert.throws(
    () => verify({ publicKeys: [publicKeys[0], publicKeys[2]], threshold: 1 }),
    /Untrusted/,
  );
  assert.throws(() => verify({ threshold: 3 }), /count/);
  assert.throws(() => verify({ threshold: 4 }), /policy/);
  assert.throws(
    () => verify({ publicKeys: [...publicKeys, publicKeys[1]] }),
    /Duplicate/,
  );
  const sameKey = [rows[0], endorse(keys[0])];
  assert.throws(
    () => assembleAuthorityApproval(text, metadata, sameKey),
    /Duplicate/,
  );
  for (const update of [
    ({ signatures }) => signatures.reverse(),
    ({ signatures }) => {
      signatures[1] = signatures[0];
    },
    ({ signatures }) => {
      signatures[1].signatureBase64 = signatures[0].signatureBase64;
    },
    ({ signatures }) => {
      signatures[1].keyId = "0".repeat(64);
    },
    ({ signatures }) => {
      signatures[1].signatureBase64 = endorse(keys[2]).signatureBase64;
    },
  ]) {
    assert.throws(() => verify({ threshold: 1 }, edited(update)));
  }
});

test("reject unknown, missing, duplicate, noncanonical and oversized envelope data", () => {
  for (const source of [
    null,
    "{",
    approval.trim(),
    approval.replaceAll("\n", "\r\n"),
    approval.replace('"sequence": 8', '"sequence": 8.0'),
    approval.replace('"sequence": 8', '"sequence": 7, "sequence": 8'),
    approval.replace('"signatures":', '"signatures": [], "signatures":'),
    edited((data) => {
      data.publicKeys = publicKeys;
    }),
    edited(({ statement }) => {
      statement.extra = true;
    }),
    edited(({ statement }) => {
      delete statement.purpose;
    }),
    edited(({ statement }) => {
      statement.purpose = "other";
    }),
    edited(({ statement }) => {
      statement.algorithm = "ML-DSA-44";
    }),
    edited(({ statement }) => {
      statement.format = "qavvi.authority-approval.v2";
    }),
    edited(({ signatures }) => {
      signatures[0].publicKeyBase64 = publicKeys[0];
    }),
    edited(({ signatures }) => {
      signatures[0].keyId = signatures[0].keyId.toUpperCase();
    }),
    edited((data) => {
      data.signatures = [];
    }),
    edited((data) => {
      data.signatures = Array(11).fill(data.signatures[0]);
    }),
  ])
    assert.throws(() => verify({}, source));
  for (const big of [
    "x".repeat(maxAuthorityApprovalBytes + 1),
    "é".repeat(maxAuthorityApprovalBytes / 2 + 1),
  ])
    assert.throws(() => verify({}, big), /size/);
});

test("invalid public keys, signatures and non-standard base64 fail closed", () => {
  for (const encoded of [
    "",
    publicKeys[0] + " ",
    publicKeys[0].slice(0, -1) + "!",
    publicKeys[0].slice(0, -1),
    rows[0].signatureBase64,
  ]) {
    assert.throws(
      () => verify({ publicKeys: [...publicKeys.slice(0, 2), encoded] }),
      /encoding/,
    );
  }
  // A permissive decoder can ignore nonzero pad bits. Require round-trip base64.
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const last = publicKeys[0].at(-2);
  const alternate =
    publicKeys[0].slice(0, -2) + alphabet[alphabet.indexOf(last) + 1] + "=";
  assert.ok(
    Buffer.from(alternate, "base64").equals(
      Buffer.from(publicKeys[0], "base64"),
    ),
  );
  assert.throws(
    () => verify({ publicKeys: [alternate, publicKeys[1]] }),
    /encoding/,
  );
  for (const signatureBase64 of [
    "",
    null,
    rows[0].signatureBase64.slice(1),
    "!".repeat(4412),
    publicKeys[0],
  ]) {
    assert.throws(() =>
      assembleAuthorityApproval(text, metadata, [
        { ...rows[0], signatureBase64 },
      ]),
    );
    assert.throws(() =>
      verify(
        {},
        edited(({ signatures }) => {
          signatures[1].signatureBase64 = signatureBase64;
        }),
      ),
    );
  }
});

test("unknown fields, accessors, sparse lists and implicit keys are rejected", () => {
  assert.throws(() =>
    authorityApprovalBytes(text, { ...metadata, secretKey: null }),
  );
  assert.throws(() => verify({ privateKey: "unexpected" }));
  assert.throws(() =>
    assembleAuthorityApproval(text, metadata, [
      { ...rows[0], secretKey: null },
    ]),
  );
  assert.throws(() => assembleAuthorityApproval(text, metadata, []));
  assert.throws(() => assembleAuthorityApproval(text, metadata, Array(1)));
  assert.throws(() =>
    assembleAuthorityApproval(
      text,
      metadata,
      Array(maxAuthorityApprovers + 1).fill(rows[0]),
    ),
  );
  assert.throws(() =>
    verify({
      publicKeys: Array(maxAuthorityApprovers + 1).fill(publicKeys[0]),
    }),
  );
  let called = false;
  const getter = {
    enumerable: true,
    get() {
      called = true;
      return 8;
    },
  };
  assert.throws(() =>
    authorityApprovalBytes(
      text,
      Object.defineProperty({ ...metadata }, "sequence", getter),
    ),
  );
  assert.throws(() =>
    verify({ publicKeys: Object.defineProperty([...publicKeys], 0, getter) }),
  );
  assert.equal(called, false);
});

test("all ten signers fit the byte bound", () => {
  const extras = Array.from(
    { length: maxAuthorityApprovers - keys.length },
    () => ml_dsa65.keygen(),
  );
  try {
    const all = [...keys, ...extras].map((key) => endorse(key));
    const full = assembleAuthorityApproval(text, metadata, all);
    assert.ok(Buffer.byteLength(full) <= maxAuthorityApprovalBytes);
    const result = verify(
      {
        threshold: maxAuthorityApprovers,
        publicKeys: all.map((row) => row.publicKeyBase64),
      },
      full,
    );
    assert.equal(result.signers.length, maxAuthorityApprovers);
  } finally {
    for (const { secretKey } of extras) secretKey.fill(0);
  }
});

const filePolicy = { ...pins, publicKeys, threshold: 2, minSequence: 8 };
const policyText = pretty(filePolicy);
const policyPin = { sha256: sha(policyText), genesisHash: authorityMainnet };
test("a separately pinned policy file binds its own digest, keys, lock digest and network", () => {
  const parsed = parseAuthorityApprovalPolicy(policyText, policyPin);
  assert.equal(parsed.sha256, sha(text));
  assert.ok(Object.isFrozen(parsed) && Object.isFrozen(parsed.publicKeys));
  assert.ok(!Object.hasOwn(parsed, "now"));
  assert.equal(
    verifyAuthorityApproval(text, approval, { ...parsed, now: issuedAt })
      .verified,
    true,
  );
  for (const invalid of [
    { sha256 },
    { sha256: policyPin.sha256.toUpperCase() },
    { genesisHash: authorityDevnet },
    { genesisHash: undefined },
    { now: issuedAt },
  ]) {
    assert.throws(() =>
      parseAuthorityApprovalPolicy(policyText, { ...policyPin, ...invalid }),
    );
  }
  const reducedThreshold = pretty({ ...filePolicy, threshold: 1 });
  assert.throws(
    () => parseAuthorityApprovalPolicy(reducedThreshold, policyPin),
    /checksum/,
  );
});
test("even correctly pinned files reject clock injection, duplicate keys and noncanonical order", () => {
  for (const raw of [
    pretty(policy),
    policyText.trimEnd(),
    policyText.replaceAll("\n", "\r\n"),
    pretty(Object.fromEntries(Object.entries(filePolicy).reverse())),
    policyText.replace('"threshold": 2', '"threshold": 1, "threshold": 2'),
    policyText.replace('"minSequence": 8', '"minSequence": 8.0'),
    pretty({ ...filePolicy, threshold: 4 }),
    pretty({ ...filePolicy, minSequence: 0 }),
    pretty({ ...filePolicy, applicationId: "invalid space" }),
    pretty({ ...filePolicy, sha256: "wrong" }),
    pretty({ ...filePolicy, publicKeys: [publicKeys[0], publicKeys[0]] }),
    pretty({ ...filePolicy, publicKeys: [publicKeys[0], "wrong"] }),
    "{",
    "x".repeat(maxAuthorityPolicyBytes + 1),
    "é".repeat(maxAuthorityPolicyBytes / 2 + 1),
  ]) {
    assert.throws(() =>
      parseAuthorityApprovalPolicy(raw, { ...policyPin, sha256: sha(raw) }),
    );
  }
});
