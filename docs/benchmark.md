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

In this checkout, the CLI and `verifyBenchmark` can check the original UTF-8 bytes before a JSON parser loses duplicate keys or rounds a fractional compute count. For example, a report that lists 20,001 CU in both the row and its execution metadata still fails. The native transfer signed a limit of 20,000 CU. The limit belongs to that transfer profile. Legacy Ed25519 transfers have no such signed field.

```js
import { verifyBenchmark } from "@qavvi/capsules/benchmark";
import { readEvidenceBytes } from "@qavvi/capsules/finality/files";

const bytes = await readEvidenceBytes("edgenet-001.json", 8 * 1024 * 1024);
const report = await verifyBenchmark(bytes);
console.log(report.verification, report.verifiedTransfers);
```

The published archive prints `offline-snapshot 64`. A browser can pass a `Uint8Array` from a local file. Check the file size first. The verifier accepts up to 8 MiB, 32 levels of nesting and 262,144 opening brackets, opening braces and commas outside strings in total. It needs a JSON parser that exposes the original numeric token through `context.source`. Fractional timings are allowed. A missing execution count remains unknown and drops out of the paired compute statistics.

Parsed objects still work, but only the original bytes allow these parsing checks. `summarizeBenchmark` checks the fixed profile and computes statistics. Use `verifyBenchmark` to verify signed transactions. Neither authenticates the provider's compute measurement. Capsules 0.38.0 predates these changes.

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

export async function checkBuild(signedV2Bytes, run) {
  const { current, feePayerScheme } = inspectSignerBudget(signedV2Bytes);
  if (feePayerScheme !== "ML-DSA-44" || current.ed25519 || current.remainingBytes < 128)
    throw Error("Signer policy or app size margin failed");
  const { summary } = await verifyBenchmark(run);
  if (!summary.completePairs || summary.incompletePairs) throw Error("Incomplete run");
  return summary.delta.finalizedMs;
}
```

The size model assumes a fixed serialized message length. A real migration can require different accounts or instructions. Inspect the final signed bytes locally. A passing size or signature check alone cannot establish safety, inclusion, execution or network activation. Consult the [Solana activation page](https://solana.com/upgrades/post-quantum-transaction-signing) before targeting another cluster.
