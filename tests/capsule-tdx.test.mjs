import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  createSolanaWorker,
  createTransferMessage,
  reviewSolanaTransaction,
  inspectSolanaTransaction,
} from "qavvi-agent-kit/solana";
import fs from "node:fs/promises";
import test from "node:test";
import dcap from "@phala/dcap-qvl";
import { createTdxVerifier, quoteTdx } from "../src/capsules/tdx.js";

// One historical Intel-signed quote and its original collateral. The sample is
// not a Qavvi worker. Keep these pins and the simulated clock out of runtime code.
const sample = JSON.parse(
  readFileSync(new URL("./fixtures/capsule-tdx.json", import.meta.url)),
);
const quote = Buffer.from(sample.quote, "base64");
const reportData = Buffer.from(
  "9a9d48e7f6799642d3d1b34e1e5e1742d4bb02dd6ddd551862c1211d35c304f9eca3efdbb481601c163cf52493d6e44aed55d51ec39b7e518fadb92c2b523f20",
  "hex",
);
const measurements = {
  mrTd: "91eb2b44d141d4ece09f0c75c2c53d247a3c68edd7fafe8a3520c942a604a407de03ae6dc5f87f27428b2538873118b7",
  rtMr0:
    "44c0197b39157fdd7a4dcc44767f9d6b0bb3977c7a8e347b8492f827fe9d9e5c48aca29b220b80b6a540cf994b9bc9c0",
  rtMr1:
    "0084452c01668329d4bc06acdf58a7205c26743304509973949e5619bf81a6a7aea8c323c173019b3093d54e579e9378",
  rtMr2:
    "d833feef2cd945148aa38ead2c53e9b7f138190aaaebfc551dccd829fc207aa3ba80b70870d7330733642e01d48c3132",
  rtMr3: "0".repeat(96),
};

function historical(t) {
  t.mock.method(Date, "now", () => Date.parse("2025-06-19T10:32:27Z"));
  return t.mock.method(
    dcap,
    "getCollateralFromPcs",
    async () => sample.collateral,
  );
}

function flipped(bytes, index) {
  const copy = Buffer.from(bytes);
  copy[index] ^= 1;
  return copy;
}

test("verifies an Intel TDX quote against its signed historical collateral", async (t) => {
  const fetch = historical(t);
  const pins = { ...measurements };
  const verify = createTdxVerifier({ measurements: pins });
  const evidence = {
    quote: Uint8Array.from(quote),
    reportData: Uint8Array.from(reportData),
  };
  const result = verify(evidence);
  // Caller references may change while Intel collateral is in flight.
  pins.mrTd = "1".repeat(96);
  evidence.quote.fill(0);
  evidence.reportData.fill(0);
  assert.equal(await result, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(fetch.mock.calls[0].arguments, [
    quote,
    { timeoutMs: 10_000 },
  ]);
});

test("requires exact MRTD and all four RTMR pins and rejects typos", async (t) => {
  const fetch = historical(t);
  for (const key of Object.keys(measurements)) {
    const incomplete = { ...measurements };
    delete incomplete[key];
    assert.throws(
      () => createTdxVerifier({ measurements: incomplete }),
      /MRTD/,
    );
    const verify = createTdxVerifier({
      measurements: { ...measurements, [key]: "f".repeat(96) },
    });
    await assert.rejects(verify({ quote, reportData }), /measurement mismatch/);
  }
  for (const wrong of [
    { rtmr3: "0".repeat(96) },
    { mrTd: "0".repeat(96) },
    { rtMr0: "F".repeat(96) },
    { rtMr1: "0" },
    { mrOwner: null },
  ])
    assert.throws(() =>
      createTdxVerifier({ measurements: { ...measurements, ...wrong } }),
    );
  const additional = createTdxVerifier({
    measurements: { ...measurements, mrConfigId: "f".repeat(96) },
  });
  await assert.rejects(additional({ quote, reportData }), /mrConfigId/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("refuses altered challenge, debug, wrong TEE and malformed quotes before fetching collateral", async (t) => {
  const fetch = historical(t);
  const verify = createTdxVerifier({ measurements });
  for (const wrong of [
    reportData.subarray(1),
    flipped(reportData, 63),
    Array.from(reportData),
  ])
    await assert.rejects(verify({ quote, reportData: wrong }), /REPORTDATA/);
  // v4 has a 48 byte header and TDATTRIBUTES starts at report offset 120.
  await assert.rejects(
    verify({ quote: flipped(quote, 168), reportData }),
    /non-debug/,
  );
  const sgx = Buffer.from(quote);
  sgx.writeUInt32LE(0, 4);
  for (const wrong of [
    null,
    new Uint8Array(16_385),
    sgx,
    quote.subarray(0, 100),
    flipped(quote, 636 + 128),
    Buffer.concat([quote, Buffer.alloc(1)]),
  ])
    await assert.rejects(verify({ quote: wrong, reportData }), /TDX/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("real DCAP verification rejects a damaged signature, invalid endorsements, and expired collateral", async (t) => {
  const fetch = historical(t);
  const verify = createTdxVerifier({ measurements });
  await assert.rejects(
    verify({ quote: flipped(quote, 636), reportData }),
    /verification failed/,
  );
  for (const key of [
    "pck_crl",
    "root_ca_crl",
    "qe_identity_signature",
    "tcb_info_signature",
  ]) {
    const changed = flipped(
      Buffer.from(sample.collateral[key], "hex"),
      1,
    ).toString("hex");
    fetch.mock.mockImplementationOnce(async () => ({
      ...sample.collateral,
      [key]: changed,
    }));
    await assert.rejects(verify({ quote, reportData }), /verification failed/);
  }
  Date.now.mock.mockImplementation(() => Date.parse("2026-01-01T00:00:00Z"));
  await assert.rejects(verify({ quote, reportData }), /verification failed/);
});

test("fails closed on network errors and every status other than UpToDate", async (t) => {
  const fetch = historical(t);
  const verify = createTdxVerifier({ measurements });
  fetch.mock.mockImplementationOnce(async () => {
    throw Error("unavailable");
  });
  await assert.rejects(verify({ quote, reportData }), /obtain Intel/);
  const verified = dcap.verify(
    quote,
    sample.collateral,
    Math.floor(Date.now() / 1000),
  );
  for (const status of [
    "OutOfDate",
    "ConfigurationNeeded",
    "Revoked",
    undefined,
  ]) {
    const mock = t.mock.method(dcap, "verify", () => ({ ...verified, status }));
    await assert.rejects(verify({ quote, reportData }), /UpToDate/);
    mock.mock.restore();
  }
});

test("TSM writes exactly 64 bytes, validates the provider and result, and removes only its own item", async (t) => {
  let dir;
  const mkdir = t.mock.method(fs, "mkdir", async (item) => {
    assert.match(
      item,
      /^\/sys\/kernel\/config\/tsm\/report\/qavvi-[a-f0-9-]{36}$/,
    );
    dir = item;
  });
  const rmdir = t.mock.method(fs, "rmdir", async (item) =>
    assert.equal(item, dir),
  );
  const write = t.mock.method(fs, "writeFile", async (path, bytes) => {
    assert.equal(path, dir + "/inblob");
    assert.deepEqual(bytes, reportData);
  });
  const read = t.mock.method(fs, "readFile", async (path) => {
    if (path === dir + "/provider") return "tdx_guest\n";
    assert.equal(path, dir + "/outblob");
    return Buffer.concat([quote, Buffer.alloc(70)]);
  });
  await assert.rejects(quoteTdx(new Uint8Array(65)), /64 bytes/);
  assert.equal(mkdir.mock.callCount(), 0);
  assert.deepEqual(await quoteTdx(reportData), quote);
  const firstDir = dir;
  read.mock.mockImplementationOnce(async () => "sev_guest\n");
  await assert.rejects(quoteTdx(reportData), /provider/);
  assert.notEqual(dir, firstDir);
  assert.equal(write.mock.callCount(), 1);
  read.mock.mockImplementation(async (path) =>
    path.endsWith("/provider") ? "tdx_guest" : flipped(quote, 631),
  );
  await assert.rejects(quoteTdx(reportData), /REPORTDATA/);
  read.mock.mockImplementation(async (path) =>
    path.endsWith("/provider")
      ? "tdx_guest"
      : Buffer.concat([quote, Buffer.from([1])]),
  );
  await assert.rejects(quoteTdx(reportData), /quote length/);
  mkdir.mock.mockImplementationOnce(async () => {
    throw Error("read only");
  });
  await assert.rejects(quoteTdx(reportData), /writable/);
  assert.equal(rmdir.mock.callCount(), 4);
});

// Single-process integration test only. The production wallet must pin the
// worker fingerprint separately and verify outside the worker's trust boundary.
async function exerciseReview(attest, pins) {
  const policy = {
    genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
    recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
    maxLamports: "2",
  };
  const message = createTransferMessage({
    sender: policy.sender,
    recipient: policy.recipient,
    lamports: "1",
    recentBlockhash: "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4",
  });
  const seed = randomBytes(32);
  const worker = await createSolanaWorker({ seed, policy, attest });
  seed.fill(0);
  try {
    const context = {
      policy,
      message,
      workerPin: worker.fingerprint,
      challenge: randomBytes(32).toString("hex"),
      verifyHardware: createTdxVerifier({ measurements: pins }),
    };
    const disclosure = await reviewSolanaTransaction({
      ...context,
      transport: worker,
    });
    const review = await inspectSolanaTransaction({
      ...context,
      ...disclosure,
    });
    assert.equal(review.hardwareVerified, true);
    assert.equal(review.transfer.lamports, "1");
    await assert.rejects(
      inspectSolanaTransaction({
        ...context,
        ...disclosure,
        challenge: randomBytes(32).toString("hex"),
      }),
      /challenge mismatch/,
    );
  } finally {
    worker.close();
  }
}

test("a genuine historical quote cannot authorize a fresh Solana review", async (t) => {
  const fetch = historical(t);
  await assert.rejects(
    exerciseReview(async () => quote, measurements),
    /REPORTDATA/,
  );
  assert.equal(fetch.mock.callCount(), 0);
});

const releaseFile = process.env.QAVVI_TDX_MEASUREMENTS;
test(
  "live TDX guest reviews and verifies an encrypted Capsule",
  {
    skip: releaseFile
      ? false
      : "Set QAVVI_TDX_MEASUREMENTS on a measured Linux TDX guest.",
  },
  async () => {
    await exerciseReview(
      quoteTdx,
      JSON.parse(readFileSync(releaseFile, "utf8")),
    );
  },
);
