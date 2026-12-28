// Read-only interoperability check for two public PQ402 transactions.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import {
  base58Encode,
  findSystemTransfer,
  parseTransactionV2,
  transactionIdHex,
  verifyTypedSignature,
} from "@pq402xyz/sdk";
import { edgenetReadRpc } from "../../src/capsules/devnet-rpc.js";
import {
  checkResult,
  decodePublicRecord,
} from "../../src/capsules/readiness-archive.js";
import { inspectTypedTransaction } from "../../src/capsules/typed-signers.js";

const revision = "61f9d6522e7a5b2ca87d4a02fdb2c7cdf02e610f";
const single = {
  fixture: "edgenet-v2-tx.bin",
  sha256: "22c5769579e7f1463fd511222ca060e2706806062cd0ddfe6271f873b919e43e",
  transactionId: "941da7845a160243b8036109a0ce925b4ead1c72cda742a789a0fee32b60373c",
  signerCount: 1,
};
const dual = {
  fixture: "edgenet_settlement.bin",
  sha256: "c595f3cec3993940ac5e6734f9bdb402eba369ceb948ad6d198ed124d2f29808",
  transactionId: "c665b43b0729f5755fa06d8672084c9c8de635b7b4837ead3a275d0ce758d5b6",
  signerCount: 2,
};
const fixtures = [single, dual];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function load({ fixture, sha256 }) {
  const bytes = readFileSync(new URL("./fixtures/" + fixture, import.meta.url));
  assert.equal(digest(bytes), sha256, "PQ402 fixture changed.");
  return new Uint8Array(bytes);
}

function verifySample(sample, wire) {
  const qavvi = inspectTypedTransaction(wire);
  const pq402 = parseTransactionV2(wire);
  const { messageBytes, transactionBytes, messageSha256, signers } = qavvi;
  assert.equal(transactionBytes, wire.length);
  assert.equal(pq402.version, qavvi.versionByte);
  assert.equal(pq402.message.length, messageBytes);
  assert.equal(digest(pq402.message), messageSha256);
  assert.equal(transactionIdHex(pq402.message), sample.transactionId);
  assert.equal(qavvi.allMlDsa44 && qavvi.signaturesVerified, true);
  assert.equal(signers.length, sample.signerCount);
  assert.equal(pq402.signatures.length, sample.signerCount);
  assert.equal(new Set(signers.map((s) => s.address)).size, sample.signerCount);
  const typedSignatureBytes = transactionBytes - messageBytes;
  // Scheme and bump, then public key and signature.
  assert.equal(typedSignatureBytes, sample.signerCount * (2 + 1312 + 2420));

  let rejectedSignatureChanges = 0;
  for (const [index, signer] of signers.entries()) {
    assert.equal(base58Encode(pq402.addresses[index]), signer.address);
    assert.equal(verifyTypedSignature(pq402, index), true);

    // Change one signature byte on a fresh copy, keeping the signed message,
    // public keys and every other signature intact. Bypass the file hash here.
    const changed = wire.slice();
    const signature = pq402.signatures[index].signature;
    changed[signature.byteOffset - wire.byteOffset] ^= 1;
    assert.throws(
      () => inspectTypedTransaction(changed),
      /Invalid ML-DSA-44 signature/,
    );
    const parsed = parseTransactionV2(changed);
    assert.deepEqual(parsed.message, pq402.message);
    for (let i = 0; i < signers.length; i++) {
      assert.equal(verifyTypedSignature(parsed, i), i !== index);
    }
    rejectedSignatureChanges++;
  }
  if (sample === dual) {
    assert.equal(pq402.instructions.length, 1);
    assert.deepEqual(findSystemTransfer(pq402), {
      fromIndex: 1,
      toIndex: 0,
      lamports: 1000n,
    });
  }
  return {
    ...sample,
    transactionBytes,
    messageBytes,
    messageSha256,
    typedSignatureBytes,
    remainingBytes: qavvi.maxBytes - transactionBytes,
    feePayer: qavvi.feePayer.address,
    scheme: qavvi.feePayer.scheme,
    qavviVerified: true,
    pq402Verified: true,
    rejectedSignatureChanges,
  };
}

export function verifyFixtures() {
  return fixtures.map((sample) => verifySample(sample, load(sample)));
}

// Timings include parsing and verifying every signer in one transaction.
// Exclude file reads, cross-checks, changed copies and all network activity.
function measure() {
  const warmup = 10;
  const iterations = 51;
  function time(verify) {
    for (let i = 0; i < warmup; i++) verify();
    const ms = Array.from({ length: iterations }, () => {
      const start = performance.now();
      const valid = verify();
      const elapsed = performance.now() - start;
      assert.equal(valid, true);
      return elapsed;
    }).sort((a, b) => a - b);
    const percentile = (p) =>
      Number(ms[Math.ceil(p * iterations) - 1].toFixed(3));
    return { medianMs: percentile(0.5), p95Ms: percentile(0.95) };
  }
  const timings = fixtures.map((sample) => {
    const wire = load(sample);
    return {
      fixture: sample.fixture,
      qavvi: time(() => inspectTypedTransaction(wire).signaturesVerified),
      pq402: time(() => {
        const tx = parseTransactionV2(wire);
        return tx.signatures.every((_, i) => verifyTypedSignature(tx, i));
      }),
    };
  });
  return { node: process.version, warmup, iterations, timings };
}

// This cluster identity is specific to the archived PQ402 sample. Edgenet
// resets. Never replace the pin with a value returned by the server.
const endpoint = "https://edgenet.solana.com";
const genesis = "AE5oKD8UMTERYvmqBFaUepp6YFXUHzaeZfsxm4swKqFC";
const slot = 769025;
const blockhash = "HeMUTzxZ2S1EsBGhC8gHtGvJiXmKiR9Kn8soNYV9PwQa";
const options = {
  commitment: "finalized",
  encoding: "base64",
  maxSupportedTransactionVersion: 2,
};

// The shared Edgenet reader deliberately excludes full blocks. Limit this
// extra read to one slot and preserve its stricter transaction number checks.
async function readBlock(fetcher) {
  const id = randomUUID();
  const signal = AbortSignal.timeout(10_000);
  const response = await fetcher(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "getBlock",
      params: [slot, { ...options, rewards: false }],
    }),
  });
  const bytes = new Uint8Array(1024 * 1024);
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    Number(response.headers.get("content-length")) > bytes.length
  ) {
    await response.body?.cancel();
    throw Error("Edgenet block unavailable.");
  }
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    assert(chunk instanceof Uint8Array && size + chunk.length <= bytes.length);
    bytes.set(chunk, size);
    size += chunk.length;
  }
  const data = decodePublicRecord(bytes.subarray(0, size));
  assert(data?.jsonrpc === "2.0" && data.id === id);
  assert(!Object.hasOwn(data, "error"));
  const block = data.result;
  checkResult(block);
  assert(block.blockhash === blockhash);
  assert(!Object.hasOwn(block, "slot") || block.slot === slot);
  assert(Array.isArray(block.transactions));
  return block.transactions;
}

function checkRecord(record, base64) {
  checkResult(record, dual.transactionId);
  const { transaction, meta } = record;
  assert(record.version === 2);
  assert(isDeepStrictEqual(transaction, [base64, "base64"]));
  assert(meta?.err === null && isDeepStrictEqual(meta.status, { Ok: null }));
  assert(meta.fee === 10000 && meta.computeUnitsConsumed === 150);
  // Pin the observed balances in account order. The fee payer received
  // 1,000 lamports from signer 1 and paid 10,000 lamports in fees.
  assert(isDeepStrictEqual(meta.preBalances, [9000050000, 1000000000, 1]));
  assert(isDeepStrictEqual(meta.postBalances, [9000041000, 999999000, 1]));
}

export async function checkEdgenet(fetcher = globalThis.fetch) {
  const wire = load(dual);
  const { transactionId } = verifySample(dual, wire);
  const base64 = Buffer.from(wire).toString("base64");
  const pin = async () => {
    const hash = await edgenetReadRpc(fetcher, "getGenesisHash", []);
    assert(hash === genesis, "Edgenet genesis changed.");
  };
  await pin();
  const tx = await edgenetReadRpc(fetcher, "getTransaction", [
    transactionId,
    options,
  ]);
  assert(tx?.slot === slot && tx.transactionIndex === 0);
  checkRecord(tx, base64);
  const entries = await readBlock(fetcher);
  assert(entries.filter((t) => t.transaction?.[0] === base64).length === 1);
  checkRecord(entries[tx.transactionIndex], base64);
  await pin();
  return {
    endpoint,
    genesis,
    transactionId,
    slot,
    blockhash,
    transactionBytesMatched: true,
    blockBytesMatched: true,
    reportedFeeLamports: tx.meta.fee,
    reportedComputeUnits: tx.meta.computeUnitsConsumed,
    readAt: new Date().toISOString(),
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const live = args.length === 1 && args[0] === "--live";
  if (args.length && !live) {
    console.error("Run node benchmark.mjs [--live]");
    process.exitCode = 2;
  } else {
    const report = {
      revision,
      fixtures: verifyFixtures(),
      localBenchmark: measure(),
      rpcObservation: null,
      consensusVerified: false,
      hardwareVerified: false,
      mainnet: false,
    };
    if (live) {
      try {
        report.rpcObservation = await checkEdgenet();
      } catch {
        console.error(
          "Edgenet record unavailable or inconsistent. Offline checks passed.",
        );
        process.exitCode = 1;
      }
    }
    console.log(JSON.stringify(report, null, 2));
  }
}
