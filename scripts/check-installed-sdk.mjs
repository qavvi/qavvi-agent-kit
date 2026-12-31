// Copy this script into a disposable consumer project. All imports resolve
// there, including the previous release installed under the capsules-baseline alias.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./", import.meta.url));
const modules = join(root, "node_modules");
const read = (name) => JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8"));
const baseline = read("capsules-baseline");
const sdk = read("@qavvi/capsules");
assert.equal(sdk.name, "@qavvi/capsules");
assert.equal(baseline.name, sdk.name);
assert.equal(sdk.version, process.argv[2], "Wrong candidate installed");
assert.notEqual(sdk.version, baseline.version);
const entry = (name, path) => name + path.slice(1);

for (const path of Object.keys(baseline.exports)) {
  assert.ok(Object.hasOwn(sdk.exports, path), `Removed SDK entry point ${path}`);
}
for (const bin of Object.keys(baseline.bin)) {
  assert.ok(Object.hasOwn(sdk.bin, bin), `Removed CLI ${bin}`);
}
for (const bin of Object.keys(sdk.bin)) {
  accessSync(join(modules, ".bin", bin), constants.X_OK);
}

// Stop on any RPC fetch, even if the verifier catches the error.
const offline = "data:text/javascript,globalThis.fetch=()=>process.exit(81)";
await import(offline);
const { replayPublicPaymentRecord, comparePublicPaymentRecords, createPublicPaymentBundle, verifyPublicPaymentBundle } =
  await import("@qavvi/capsules/public-payment");
assert.equal(typeof createPublicPaymentBundle, "function");
assert.equal(typeof verifyPublicPaymentBundle, "function");
const installed = join(modules, sdk.name);
const { inspectTypedTransaction } = await import("@qavvi/capsules/typed-signers");
const pair = inspectTypedTransaction(readFileSync(join(installed, "examples/solana/edgenet-two-signers.bin")));
assert.deepEqual(pair.signers.map(({ scheme }) => scheme), ["ML-DSA-44", "ML-DSA-44"]);
assert.equal(pair.signaturesVerified, true);
assert.equal(pair.broadcastSupported, false);
assert.equal(pair.messageSha256, "01c59e8c2a276cee61c268e7117af4b20b069f37b68255d17a2a6cdda032c8ce");
// npm can point the shared .bin link at capsules-baseline.
const cli = join(installed, sdk.bin["qavvi-public-payment"]);
const file = join(installed, "examples/solana/public-payment/record.json");
const expectedSignature = "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF";
const expectedSha256 = "ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c";
const input = { expectedSignature, record: readFileSync(file) };
const payment = (command, ...args) => JSON.parse(execFileSync(process.execPath, [
  "--import", offline, cli, command, expectedSignature, file, ...args,
], { encoding: "utf8", stdio: "pipe" }));
const replay = replayPublicPaymentRecord({ ...input, expectedSha256 });
assert.deepEqual(payment("replay", "--sha256", expectedSha256), replay);
assert.partialDeepStrictEqual(replay, {
  scope: "archived-public-transfer", network: "mainnet-beta",
  signature: expectedSignature, recordSha256: expectedSha256, digestChecked: true,
  slot: 485853042, transactionIndex: 7, statusContextSlot: 486907661,
  lamports: "47729801", walletSignature: "Ed25519", finalitySource: "archived-solana-rpc",
  consensusVerified: false, hardwareVerified: false, preSigningReviewVerified: false,
  authorizesSigning: false, authorizesCredit: false,
});
const reference = join(installed, "examples/solana/public-payment/reference.json");
const comparison = comparePublicPaymentRecords({ ...input, reference: readFileSync(reference) });
assert.deepEqual(payment("compare", reference), comparison);
assert.deepEqual(comparison.differences, []);
assert.partialDeepStrictEqual(comparison, {
  matches: true, identicalBytes: false, independentSourcesVerified: false,
  reference: { statusContextSlot: 486908952,
    recordSha256: "92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b" },
  consensusVerified: false, authorizesSigning: false, authorizesCredit: false,
});
// Compare the installed CLI with the SDK for an exact invoice slot, then
// move the invoice one slot later. Both read heights are still in range.
const expectedSolTransfer = {
  sender: "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
  recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
  lamports: "47729801",
};
// The two archived mainnet observations above agree on the transfer
// despite their different status context slots. Only compare their RPC results.
const { signedBytesFromRecord, verifyReadinessTransferPair } =
  await import("@qavvi/capsules/readiness");
const observed = JSON.parse(input.record).transaction;
const second = JSON.parse(readFileSync(reference)).transaction;
const checkPair = () => verifyReadinessTransferPair(
  signedBytesFromRecord(observed), observed, second,
  { expectedFeePayer: expectedSolTransfer.sender, expectedSolTransfer, maxFeeLamports: "5000" },
);
assert.partialDeepStrictEqual(checkPair(), {
  transactionId: expectedSignature, slot: 485853042, transactionIndex: 7,
  computeUnitsConsumed: null, solReferenceMatched: true, balanceReplayVerified: true,
  rpcFinalized: false, independentSourcesVerified: false,
});
second.transactionIndex++;
assert.throws(checkPair, /disagree/);
const { verifyEdgenetSwapPair } = await import("@qavvi/capsules/edgenet-swap");
const swap = JSON.parse(readFileSync(join(installed, "examples/solana/edgenet-ml-dsa-swap.json")));
const swapCopy = structuredClone(swap.record);
const compareSwap = () => verifyEdgenetSwapPair(swap.record, swapCopy, {
  wire: signedBytesFromRecord(swap.record), terms: swap.terms, transactionId: swap.transactionId,
});
assert.partialDeepStrictEqual(compareSwap(), {
  slot: 607920, transactionIndex: 0, computeUnitsConsumed: 255,
  swapReferenceMatched: true, independentSourcesVerified: false, finalized: false,
});
swapCopy.meta.preBalances[0]++;
swapCopy.meta.postBalances[0]++;
assert.throws(compareSwap, /disagree/);
const compareInvoice = (firstSlot, lastSlot) => comparePublicPaymentRecords({
  ...input, reference: readFileSync(reference), expectedSolTransfer,
  paymentSlotWindow: { firstSlot, lastSlot },
});
const cliInvoice = (firstSlot, lastSlot) => payment("compare", reference,
  "--expect-sender", expectedSolTransfer.sender, "--expect-recipient", expectedSolTransfer.recipient,
  "--expect-lamports", expectedSolTransfer.lamports,
  "--first-slot", String(firstSlot), "--last-slot", String(lastSlot),
);
const invoice = compareInvoice(485853042, 485853042);
assert.deepEqual(cliInvoice(485853042, 485853042), invoice);
assert.partialDeepStrictEqual(invoice, {
  matches: true, solTransferMatched: true, reportedSlotInWindow: true, authorizesCredit: false,
});
assert.throws(() => compareInvoice(485853043, 490000000));
assert.throws(() => cliInvoice(485853043, 490000000), { status: 1, stdout: "" });
// A valid record by itself can never pass as a hardware audit bundle.
await assert.rejects(verifyPublicPaymentBundle({
  expectedSignature, bundle: input.record, expectedSha256,
}));
assert.throws(() => payment("verify-bundle", "--sha256", expectedSha256), { status: 1, stdout: "" });
const wrongDigest = "0".repeat(64);
assert.throws(() => replayPublicPaymentRecord({ ...input, expectedSha256: wrongDigest }));
assert.throws(() => payment("replay", "--sha256", wrongDigest), { status: 1, stdout: "" });

const declarations = [];
let retained = 0;
for (const path of Object.keys(sdk.exports)) {
  const name = entry(sdk.name, path);
  const current = await import(name);
  if (Object.hasOwn(baseline.exports, path)) {
    const prior = await import(entry("capsules-baseline", path));
    for (const [key, value] of Object.entries(prior)) {
      assert.ok(Object.hasOwn(current, key), `Removed ${name} export ${key}`);
      assert.equal(typeof current[key], typeof value, `Changed ${name} export ${key}`);
      retained++;
    }
  }
  // A fresh object literal catches missing AND extra value declarations.
  // Type-only exports correctly stay outside keyof typeof import(...).
  const surface = Object.fromEntries(Object.keys(current).map(key => [key, true]));
  declarations.push(
    `const api${declarations.length}: Record<keyof typeof import(${JSON.stringify(name)}), true> = ${JSON.stringify(surface)};`,
  );
}
const dir = mkdtempSync(join(root, "sdk-types-"));
try {
  const file = join(dir, "exports.mts");
  writeFileSync(file, declarations.join("\n") + `
    import { verifyPublicPaymentBundle } from "@qavvi/capsules/public-payment";
    import type { PublicSolOrder, PublicPaymentSlotWindow } from "@qavvi/capsules/public-payment";
    declare const input: { expectedSignature: string; expectedSha256: string; bundle: Uint8Array };
    declare const optional: { reference?: Uint8Array };
    declare const reference: Uint8Array;
    declare const expectedReferenceSha256: string;
    verifyPublicPaymentBundle(input);
    verifyPublicPaymentBundle({ ...input, ...optional });
    const result = await verifyPublicPaymentBundle({ ...input, reference, expectedReferenceSha256 });
    const digest: string | undefined = result.referenceSha256;
    const pinned: boolean | undefined = result.referenceDigestChecked;
    const identical: boolean | undefined = result.referenceIdenticalBytes;
    declare const expectedSolTransfer: PublicSolOrder;
    const paymentSlotWindow: PublicPaymentSlotWindow = { firstSlot: 1, lastSlot: 10 };
    const invoice = await verifyPublicPaymentBundle({ ...input, expectedSolTransfer, paymentSlotWindow });
    const inRange: true | undefined = invoice.reportedSlotInWindow;
    // @ts-expect-error A slot window requires an approved order.
    verifyPublicPaymentBundle({ ...input, paymentSlotWindow });
    // @ts-expect-error A reference digest cannot be used without a reference file.
    verifyPublicPaymentBundle({ ...input, expectedReferenceSha256 });
    import { extractBenchmarkTransfer, verifyBenchmark } from "@qavvi/capsules/benchmark";
    import type { BenchmarkRun } from "@qavvi/capsules/benchmark";
    declare const run: BenchmarkRun;
    declare const archive: Uint8Array;
    const measured = await verifyBenchmark(archive, { expectedSha256: input.expectedSha256 });
    const archivePin: string = measured.archiveSha256;
    verifyBenchmark(run, { rpc: false });
    // @ts-expect-error A parsed object cannot prove the original file digest.
    verifyBenchmark(run, { expectedSha256: input.expectedSha256 });
    declare const expectedTransactionId: string;
    const selection = { expectedSha256: archivePin, expectedTransactionId };
    const exported = extractBenchmarkTransfer(archive, selection);
    const recordBytes: Uint8Array = exported.recordBytes;
    const wireBytes: Uint8Array = exported.wire;
    const snapshot: "offline-snapshot" = exported.verification;
    import { verifyReadinessTransferPair } from "@qavvi/capsules/readiness";
    import type { ReadinessTransferBudget, ReadinessTransferPairReport } from "@qavvi/capsules/readiness";
    declare const budget: ReadinessTransferBudget;
    declare const left: unknown, right: unknown;
    const matched: ReadinessTransferPairReport = verifyReadinessTransferPair(wireBytes, left, right, budget);
    const position: number | null = matched.transactionIndex;
    const agreement: true = matched.solReferenceMatched;
    const finalized: false = matched.rpcFinalized;
    const independent: false = matched.independentSourcesVerified;
    // @ts-expect-error Matching observations alone cannot supply an approved order.
    verifyReadinessTransferPair(wireBytes, left, right);
    import { verifyEdgenetSwapPair } from "@qavvi/capsules/edgenet-swap";
    import type { EdgenetSwapExpected, EdgenetSwapPairReport } from "@qavvi/capsules/edgenet-swap";
    declare const approved: EdgenetSwapExpected;
    const swap: EdgenetSwapPairReport = verifyEdgenetSwapPair(left, right, approved);
    const swapPosition: number | null = swap.transactionIndex;
    const swapCompute: number | null = swap.computeUnitsConsumed;
    const swapMatch: true = swap.swapReferenceMatched;
    const swapFinalized: false = swap.finalized;
    const swapIndependent: false = swap.independentSourcesVerified;
    // @ts-expect-error A pair of records cannot supply the approved swap.
    verifyEdgenetSwapPair(left, right);
    // @ts-expect-error Transfer selection requires an independent file digest.
    extractBenchmarkTransfer(archive, { expectedTransactionId });
    // @ts-expect-error Export always requires the original archive bytes.
    extractBenchmarkTransfer(run, selection);
  `);
  execFileSync(process.execPath, [
    join(modules, "typescript/bin/tsc"), "--noEmit", "--strict", "--module",
    "NodeNext", "--target", "ES2022", file,
  ], { cwd: dir, stdio: "inherit" });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify({
  baseline: baseline.version, candidate: sdk.version, retained,
  entrypoints: declarations.length, commands: Object.keys(sdk.bin).length,
}));
