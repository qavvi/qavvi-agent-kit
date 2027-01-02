# Qavvi Post-Quantum Benchmark

[Explore the dashboard](https://qavvi.xyz/benchmark) · [Download the first run](https://qavvi.xyz/benchmarks/edgenet-001.json) · [Check the public digest](https://github.com/qavvi/qavvi-agent-kit/blob/main/benchmarks/SHA256SUMS)

How does a native ML-DSA-44 payment compare with an Ed25519 payment? We sent 32 matched pairs of 0.001 test SOL transfers on Solana Edgenet. Each transfer used one System Program instruction. Its signer paid the fee. All 64 transactions executed successfully according to the finalized RPC records. The cluster ran Agave 5.0.0-alpha.2, feature set 1495167912. The run took place on December 19, 2026 from 16:37:28 to 16:39:35 UTC, covering slots 845179 to 845822. The runner used Node 25.1.0 on macOS arm64.

| Measure | Legacy Ed25519 | Native v2 ML-DSA-44 |
| --- | ---: | ---: |
| Transfers reported finalized | 32 of 32 | 32 of 32 |
| Signed transaction | 215 bytes | 3,898 bytes |
| Fee per payment | 5,000 lamports | 5,000 lamports |
| Local signing, median | 1.91 ms | 9.83 ms |
| Local signature check, median | 4.27 ms | 2.92 ms |
| Send to RPC acceptance, median | 170.03 ms | 175.59 ms |
| Send to first observed finalized status, median | 343.85 ms | 351.40 ms |
| Same observation, p95 | 685.35 ms | 680.25 ms |

The median within-pair difference was **+6.78 ms** for the first observed finalized status. Differences ranged from -340.44 to +345.08 ms. The first nonempty status already said finalized for 62 of 64 transfers. Network round trips and the 150 ms polling interval limit the timing resolution. This sample cannot isolate a few milliseconds of validator work, predict mainnet latency or establish throughput.

## Reproduce the checks

Use a clean directory and Node 22.13 or newer. The first command downloads the public snapshot. Check its digest against the separately published GitHub copy. The CLI reads a local file and never submits a transaction.

```sh
curl --fail --location https://qavvi.xyz/benchmarks/edgenet-001.json -o edgenet-001.json
shasum -a 256 edgenet-001.json
npm install @qavvi/capsules
npx --no-install qavvi-verify-benchmark edgenet-001.json
npx --no-install qavvi-verify-benchmark edgenet-001.json --rpc
```

The SHA-256 digest of the first run is `4889f7e386aea40392b2e7b4d4b926c37533b62c063f2a465a35ba44c3539084`.

- **Locally verifiable.** Parse the actual transaction bytes, verify each signature and payer, reconstruct transaction IDs and exact instructions, then check recorded execution, fees and running balances for consistency. The separate Ed25519 setup splits faucet funds between the two payers. It is excluded from the timings. The faucet ID is informational.
- **Read from Edgenet.** With `--rpc`, confirm the pinned cluster genesis and fetch each finalized transfer and the setup again. The check fails if the [temporary cluster](https://edgenet.solana.com/info.json) resets, prunes records, returns inconsistent data or becomes unavailable. Archived signatures remain checkable. This step relies on the RPC for execution and finality. [Draft validator consensus verification](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality-settlement.md) is a separate experiment.
- **Reported by the runner.** Transaction signatures do not cover wall clocks, elapsed timings, missing attempts or RPC metadata. Recomputing the tables checks arithmetic. A matching file digest identifies the same data. Neither authenticates the runner's clock. Repeat the experiment with your own machine and connection.

### Check the original benchmark file

The verifier in this branch can require an exact copy of a reviewed archive. For example, someone could change a signing time without changing a single transaction signature. Keep the expected SHA-256 digest separately in a reviewed CI configuration. Computing it from the incoming file during the same job would accept the edit.

Run this offline from the repository root with dependencies installed. The digest below comes from the reviewed first run. These options require this checkout or an SDK built from it. Capsules 0.38.0 predates them.

```sh
node examples/solana/benchmark-verify.mjs benchmarks/edgenet-001.json --sha256 4889f7e386aea40392b2e7b4d4b926c37533b62c063f2a465a35ba44c3539084
```

The installed `qavvi-verify-benchmark` command accepts the same arguments. Supply 64 lowercase hex characters. A mismatch stops verification before parsing or any optional `--rpc` reads. The CLI exits with code 2 for invalid arguments and 1 for failed verification. Even a single added newline changes the digest. A matching file still has to pass the transaction and record checks.

When the archive reports a transaction index, including zero, an RPC reread must report the same position in the slot. Missing or null positions in the archive remain unknown. Conflicting transaction ID labels and nested RPC envelopes fail verification. The verifier reads execution status from `meta.err` and rejects an extra `meta.error` field even if it is null.

With `--rpc`, this checkout compares `meta.loadedAccountsDataSize` for the funding split and each successful transfer. If both records report a byte count, they must agree, even below the signed limit. Zero counts as a measurement. A missing or null count on either side skips only this comparison. Each reported count still has to fit any signed byte limit, even when compute usage is missing. The SDK calls `onProgress` only after the record passes these checks.

In this checkout, the CLI and `verifyBenchmark` can check the original UTF-8 bytes before a JSON parser loses duplicate keys or rounds a fractional compute count. For example, a report that lists 20,001 CU in both the row and its execution metadata still fails. The native transfer signed a limit of 20,000 CU. The limit belongs to that transfer profile. Legacy Ed25519 transfers have no such signed field.

```js
import { verifyBenchmark } from "@qavvi/capsules/benchmark";
import { readEvidenceBytes } from "@qavvi/capsules/finality/files";

const bytes = await readEvidenceBytes("edgenet-001.json", 8 * 1024 * 1024);
const report = await verifyBenchmark(bytes, {
  expectedSha256: "4889f7e386aea40392b2e7b4d4b926c37533b62c063f2a465a35ba44c3539084",
});
console.log(report.verification, report.verifiedTransfers);
```

The published archive prints `offline-snapshot 64`. A browser can pass a `Uint8Array` from a local file. Check the file size first. The verifier accepts up to 8 MiB, 32 levels of nesting and 262,144 opening brackets, opening braces and commas outside strings in total. It needs a JSON parser that exposes the original numeric token through `context.source`. Fractional timings are allowed. A missing execution count remains unknown and drops out of the paired compute statistics.

Only a successful check against a supplied digest includes `archiveSha256` in the report. It identifies the file, while the runner still controls its clock and the provider reports compute usage. Omit `expectedSha256` entirely for an unpinned check. Parsed objects still work without a pin. Use plain options with only `rpc`, `onProgress` and `expectedSha256` as needed. The verifier rejects unknown options to catch misspelled pins. `summarizeBenchmark` checks the fixed profile and computes statistics. Use `verifyBenchmark` to verify signed transactions.

## Replay one transfer in the Solana Readiness Action

Use this checkout or an SDK packed from it. The published 0.38.0 package predates this export. Start in the repository root with an unused output name. This example selects the ML-DSA-44 transfer at slot 845190 by its exact transaction ID.

```sh
node examples/solana/benchmark-verify.mjs benchmarks/edgenet-001.json \
  --sha256 4889f7e386aea40392b2e7b4d4b926c37533b62c063f2a465a35ba44c3539084 \
  --transaction-id 25bb98561fc48af91e724c8aec651464c6bbbce9e4cdb4136d41ffa0c7dc0e33 \
  --save-record transfer.json
```

The installed `qavvi-verify-benchmark` accepts the same flags. Export is offline and rejects `--rpc`. Both pins are required. The verifier checks the entire archive before selecting a successful measured transfer. It excludes funding and failed attempts. A changed file, a bad signature elsewhere in the run or an unknown ID stops the export. Use a trusted local directory on a filesystem supporting hard links. The writer refuses existing destinations and symlinks.

The new file contains one compact JSON transaction result, including addresses and signed bytes. Unknown record fields and nonempty provider logs stop the export. The command prints the network, verification mode and three digests. `archiveSha256` identifies the input file, `recordSha256` identifies the new JSON file and `wireSha256` identifies the signed binary inside it. Reformatting the JSON changes the record digest.

With the exported file in the workflow workspace, this step checks it against the reviewed values for this example. The Action reads one JSON file, so use `transaction-sha256` for its digest. Keep the Action revision, verifier, digests and expected ID outside the proposed change.

```yaml
- uses: qavvi/solana-readiness-action@014cb33c8843678f51bd2f4e6b7a2fe574d0714e
  with:
    transaction: transfer.json
    transaction-sha256: '76e37213e49f02bace0c80db85022616e5b9501a7171c94589ddce2b4bf2ec74'
    wire-sha256: '77f3dad2bca3bd432fc8e3b332e9712b714e9ad751ecb81a84ab31ab7c18c6c6'
    expected-transaction-id: '25bb98561fc48af91e724c8aec651464c6bbbce9e4cdb4136d41ffa0c7dc0e33'
    require-ml: 'true'
    require-replay: 'true'
    max-compute-units: '150'
```

The equivalent SDK call returns `recordBytes` and `wire` as separate byte arrays for in-memory checks. Pass the original file bytes and independently reviewed pins.

```js
import { extractBenchmarkTransfer } from "@qavvi/capsules/benchmark";
import { readEvidenceBytes } from "@qavvi/capsules/finality/files";

const archive = await readEvidenceBytes("edgenet-001.json", 8 * 1024 * 1024);
const transfer = extractBenchmarkTransfer(archive, {
  expectedSha256: "4889f7e386aea40392b2e7b4d4b926c37533b62c063f2a465a35ba44c3539084",
  expectedTransactionId: "25bb98561fc48af91e724c8aec651464c6bbbce9e4cdb4136d41ffa0c7dc0e33",
});
console.log(transfer.recordSha256, transfer.wireSha256);
```

Both tools use the same archived Edgenet observation. They check signatures and recompute balance changes from reported starting balances. They cannot establish live execution, finality, or approval of an order. For a payment policy, supply the expected sender, recipient and amount from your own order system.

## Collect another run

The [runner](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/benchmark-run.mjs) is only in the public repository. From a checkout with dependencies installed, choose a fresh file and 1 to 32 pairs. The following opt-in command creates disposable keys, requests faucet funds on the pinned test cluster and sends four test transfers plus a funding split. It takes no personal wallet, endpoint or recipient. No mainnet funds are involved.

```sh
npm run capsules:benchmark -- --send-on-edgenet --pairs 2 --out my-run.json
npm run capsules:verify-benchmark -- my-run.json --rpc
```

Keep partial files and investigate recorded IDs before another run. The runner checkpoints each signed message before submission. A failed observation does not establish that a transfer failed on chain. Ambiguous sends stop the run without a retry. Wait for blockhash expiry or a finalized record before sharing any potentially unsubmitted signed message. Use the dashboard's local file control to inspect a run without uploading it.

The runner checks simulated usage before sending and checks reported execution separately after submission. An over-limit native simulation stops before that transfer is sent. A conflicting execution count stops the run with the original transaction ID in the journal. The runner never resends that transaction.

## Method

1. Pin the genesis hash and check the cluster version, fresh addresses, funding, and fee quotes. Reuse one recipient, fixed amounts and equal starting balances. Ed25519 goes first on odd pairs and ML-DSA-44 goes first on even pairs. The first Ed25519 transfer creates the recipient's initial balance.
2. Warm each implementation with five local sign and verify cycles. Measure each primitive with a monotonic clock, outside transaction assembly and RPC calls. The JavaScript libraries and message formats differ. Results describe this client.
3. Simulate each signed transaction before submission. Submit sequentially at least one second apart with RPC preflight enabled and zero retries. Start timing immediately before the send request. The [acceptance response](https://solana.com/docs/rpc/http/sendtransaction) acknowledges submission. Poll [signature statuses](https://solana.com/docs/rpc/http/getsignaturestatuses) immediately after acceptance and then wait 150 ms after each response, with a 60 second observation limit. Each stage records the first response at or above that commitment. A later finalized transaction lookup checks execution and balances outside the timed window.
4. Count every attempted, failed and missing transfer separately. Use complete successful pairs with both values for each measurement. Median averages the two middle values for an even count. P95 uses nearest rank. Subtract Ed25519 from ML-DSA-44 inside each pair before taking the median. Check the two submission orders separately. This is a sequential latency sample. It excludes Capsule review, key generation, swaps, concurrency tests and mainnet traffic.

## Integrate a byte budget in CI

An ML-DSA-44 signer record takes 3,734 bytes including its key, signature, type and bump. A typed Ed25519 signer takes 65 bytes. The [SDK v2 profile](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/typed-signers.md) accepts at most 8,192 bytes. The earlier [two-signer exchange](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/edgenet-swap.md) leaves 414 bytes. Its timing is excluded from the transfer results.

```js
import { planSignerBudget, inspectSignerBudget, verifyBenchmark } from "@qavvi/capsules/benchmark";

const plan = planSignerBudget({ messageBytes: 310, mlDsa44: 2 });
if (!plan.fitsSizeLimit) throw Error("Transaction exceeds the SDK v2 byte limit");

export async function checkBuild(signedV2Bytes, archiveBytes, expectedSha256) {
  const { current, feePayerScheme } = inspectSignerBudget(signedV2Bytes);
  if (feePayerScheme !== "ML-DSA-44" || current.ed25519 || current.remainingBytes < 128)
    throw Error("Signer policy or app size margin failed");
  const { summary } = await verifyBenchmark(archiveBytes, { expectedSha256 });
  if (!summary.completePairs || summary.incompletePairs) throw Error("Incomplete run");
  return summary.delta.finalizedMs;
}
```

The size model assumes a fixed serialized message length. A real migration can require different accounts or instructions. Inspect the final signed bytes locally. A passing size or signature check alone cannot establish safety, inclusion, execution or network activation. Consult the [Solana activation page](https://solana.com/upgrades/post-quantum-transaction-signing) before targeting another cluster.
