# Budget post-quantum transactions on Solana

Use `qavvi-quantum` or `@qavvi/capsules/quantum` to verify signed transactions, measure program compute units (CU) and choose a limit before release. The SDK supports the Vector v1 challenge profile on devnet and native v2 transactions with at least one ML-DSA-44 signer on Edgenet. All commands except `simulate` run offline. None sign or submit a payment.

Capsules 0.38.0 adds [checks before simulation](#check-a-file-before-sharing-it-with-edgenet) and [offline file verification](#verify-the-original-file-offline-in-javascript). To compare a signed v2 transaction across Capsules, Solana Kit and web3.js, see the [Wallet Compatibility Lab](../tests/interop/wallet-lab/README.md).

## Run the included records

Install [Capsules from npm](https://www.npmjs.com/package/@qavvi/capsules) in your project with Node.js 24. The package includes the public transaction records used below. These checks run without a wallet, credentials or network access after installation.

```sh
npm install @qavvi/capsules@0.38.0
sdk=node_modules/@qavvi/capsules
q=node_modules/.bin/qavvi-quantum
data="$sdk/examples/quantum-readiness"
pins="$sdk/tests/fixtures/vector"

"$q" verify "$sdk/benchmarks/readiness-transfer.json" --max-cu 165
"$q" measure "$data/evidence/rpc/02-transfer.json"
"$q" verify "$data/evidence/rpc/06-swap.json" \
  --state "$pins/06-swap-prior.json" --policy "$pins/06-swap-policy.json"
```

| Included record | Reported program CU | Limit with 10% margin | Signature checks |
| --- | ---: | ---: | --- |
| Edgenet transfer | 150 | 165 | ML-DSA-44 fee payer and signer |
| First Vector transfer | 167,950 | 184,745 | Ed25519 payer only in this measurement |
| Vector swap | 233,797 | 257,177 | Payer, member authorization and supplied swap policy |

The native transfer's 150 CU measures the System Program. Native transaction signature processing is outside that number. Vector spends CU verifying signatures in a program. Treat these as separate workloads.

## Compare a change in CI

The included benchmark contains an archived RPC result under `raw`. Extract that field before comparison.

```sh
node -e 'console.log(JSON.stringify(require("./" + process.argv[1]).raw))' \
  "$data/benchmarks/first-vector-536145689.json" > latest.json
"$q" compare --baseline "$data/evidence/rpc/02-transfer.json" latest.json \
  --max-cu 190000 --max-regression-bps 0
```

The recorded total fell from 167,950 to 167,059 CU. Inspect `stageDeltas` to see the change. The verifier fell by 891 CU. Advance and Passthrough stayed at 1,171 and 3,481 CU. Nested calls count once inside their parent. A single pair illustrates the report. Use representative batches to assess performance.

Repeat `--baseline` for each earlier transaction and pass the current records as separate paths. Set `--min-samples` for **each** group and `--max-regression-bps` for both median and p95. For example, 200 allows a 2% increase. Both groups must also meet the CU ceiling. Exit codes are 0 for a pass, 1 for a policy violation or incomplete simulation, and 2 for invalid input or inability to complete a check. Save stdout as JSON and check the exit code.

The workload fingerprint groups similar transaction versions, signer schemes, program IDs, instruction layouts and account roles. The tool rejects duplicate IDs and mixed workloads. A matching fingerprint cannot guarantee the same program build, branch, account state or business intent. Keep those conditions consistent yourself.

## Check your own transaction

`measure`, `verify`, both sides of `compare` and the JSON input to `simulate` use the [saved record checks](readiness.md#read-a-saved-result-without-losing-precision). The CLI rejects repeated fields, inexact execution numbers and transaction labels that disagree with the signed bytes. It checks the file before making a simulation request.

For Vector transactions, the CLI also checks the original [state and policy files](vector.md#supply-your-own-trusted-inputs) supplied to `verify`. Repeated nonce or swap limit fields fail with exit code 2. Keep each file within 64 KiB.

Pass the `result` object from a successful base64 `getTransaction` response, with metadata, explicit signed compute limit and complete Vector runtime logs. Use one file per record. The CLI accepts up to 128 records per group, 512 KiB per record and 32 MiB in total. Pass your original signed binary to `verify --wire signed.bin` to require an exact byte match. Keep keys and recovery phrases out of these files.

* **Measure** checks signed transaction bytes, fee, budget and execution metadata. Vector also reconciles runtime logs against each signed instruction. `passes` refers to the CU policy. Read `authorizationVerified` separately.
* **Verify** requires authorization over the instructions. For Vector, supply trusted public keys and nonces from immediately before execution using `--state`. Use `--policy` to enforce supported swap terms. Source both independently. The bundled pins demonstrate the API. Never treat a record's own claims as trusted state.
* **Budget** accepts previously checked measurements from one workload, for example `"$q" budget 167950 167059 --headroom-bps 1000 --max-cu 190000`. It does no signature checks. The JS function accepts up to 400,000 observations.

The planner adds headroom to the **maximum** observed CU, rounding up. Its default margin is 10% and its maximum is 1,400,000 CU. A ceiling breach or insufficient sample count returns `recommendedLimit: null`. The p95 uses nearest rank. Set the limit in the transaction builder before signing and simulate the final transaction again. See [Solana's compute budget guide](https://solana.com/docs/core/fees/compute-budget).

## Simulate a native transaction

```sh
"$q" simulate --edgenet "$sdk/benchmarks/readiness-transfer.json" \
  --samples 3 --min-samples 3 --max-cu 165
```

This command accepts a signed v2 binary or a base64 RPC record with a `.json` extension. The SDK checks signatures locally and removes transaction signatures from an in-memory copy. The public Edgenet RPC still receives account addresses, instruction data and signatures embedded in instructions. Only use public test inputs. Each attempt checks the genesis hash before [simulation](https://solana.com/docs/rpc/http/simulatetransaction), replaces the blockhash and skips RPC signature verification. A failed or unmetered attempt suppresses the recommendation. A simulation uses current network state and may differ from an archived record.

This checkout rejects a successful simulation that reports more compute units than the signed v2 limit. For example, a success at 20,001 CU contradicts the archived transfer's 20,000 CU limit. `simulateQuantumBudget` rejects the promise and the CLI exits 2 without a report. Capsules 0.38.0 returned a null budget and exit 1 in this case. A valid measurement above your own `--max-cu` policy still produces a report and exit 1.

### Skip a simulation that cannot meet your sample policy

Add `--require-feasible-samples` to `simulate` or pass `requireFeasibleSamples: true` to `simulateQuantumBudget`. The following example deliberately requests too few attempts. It exits with code 2 before the genesis check or any transaction upload.

```sh
"$q" simulate --edgenet "$sdk/benchmarks/readiness-transfer.json" \
  --samples 1 --min-samples 2 --require-feasible-samples
```

Edgenet allows 1 to 10 attempts and defaults to 3. The minimum defaults to 1. With the guard enabled, a minimum of 4 requires an explicit count of at least 4. The SDK rejects an impossible plan with a `RangeError` and makes no progress callbacks. It never increases the count. A feasible plan still contacts Edgenet after local checks and can fail the CU policy or simulation.

Leave the option off to collect measurements even when there are too few attempts to pass. A complete but undersized batch then reports `passes: false` with no recommended limit and CLI exit code 1.

### Check a file before sharing it with Edgenet

Use the `q` and `sdk` variables from [the install example](#run-the-included-records). This command sends the public example to Edgenet only after the transaction ID and file digest match.

```sh
"$q" simulate --edgenet "$sdk/benchmarks/readiness-transfer.json" \
  --expect-id 156bbff38a6f13cb9ca1de20ba3fafb71f2180836cd18a35db67d9a85e0879ea \
  --transaction-sha256 4d7cba9633dffaa285035452737f13502359b6197c573109f03c107d7e2b33a5 \
  --require-evidence-pins --samples 1
```

For your own file, obtain the expected values independently from your review records. Each value uses 64 lowercase hexadecimal digits. Missing required values or mismatches exit with code 2 before the first network request.

* `--expect-id` checks the signed v2 message. Refreshing its blockhash changes the ID. Re-signing the same message can preserve it.
* `--transaction-sha256` checks the exact binary or the entire JSON file, including whitespace. Use a regular file without symbolic or extra hard links. A changed signature or different JSON formatting changes the digest.
* `--require-evidence-pins` makes the file digest mandatory. Keep it in CI to catch an omitted digest flag. The ID check remains optional.

### Verify the original file offline in JavaScript

After [installing Capsules 0.38.0](#run-the-included-records), save this example as `verify.mjs` in your project and run `node verify.mjs`. It reads the packaged Edgenet record without contacting the network.

```js
import { readFileSync } from "node:fs";
import { verifyQuantumSimulationInput } from "@qavvi/capsules/quantum";

const file = readFileSync("node_modules/@qavvi/capsules/benchmarks/readiness-transfer.json");
const expectedTransactionId = "156bbff38a6f13cb9ca1de20ba3fafb71f2180836cd18a35db67d9a85e0879ea";
const wire = verifyQuantumSimulationInput(file, {
  format: "json",
  expectedSha256: "4d7cba9633dffaa285035452737f13502359b6197c573109f03c107d7e2b33a5",
  expectedTransactionId,
});
console.log(wire.byteLength); // 3898
```

The helper requires **both** values from an independent review. Keep the original bytes. Parsing and serializing a record can change its digest. Pass a `Uint8Array` or Node.js `Buffer` with `format: "json"` for one base64 transaction result up to 512 KiB, or `format: "binary"` for signed wire bytes up to 8,192 bytes. Supply the digest of that exact input. The helper checks the digest, any ID labels in the record, the native v2 signatures and the message ID. It returns a separate copy of the signed wire. These checks do not establish execution, settlement or the accuracy of RPC metadata.

For an optional Edgenet simulation, pass that copy directly to `simulateQuantumBudget(wire, { expectedTransactionId, samples: 1 })` only after authorizing disclosure. Keep the signed bytes private and verify the file again if it is reloaded. The raw simulation API accepts signed bytes and only checks the ID when supplied. An explicit `undefined` is invalid.

## Use the SDK

When reading a file with the SDK, pass the original bytes to `parseReadinessRecord` from `@qavvi/capsules/readiness`. Pass the returned `record` to the measurement functions. Supply your own signed bytes as `expectedWire` to check that the record matches the transaction you intended to measure.

In this checkout, the [readiness reader](readiness.md#read-a-saved-result-without-losing-precision) requires a number for a known v2 `transactionIndex`. The separate `auditQuantumTransaction` archive reader also accepts exact unsigned decimal strings for that field in v1 and v2 snapshots. Neither reader verifies the reported position against a block.

```js
import {
  auditQuantumTransaction,
  measureQuantumTransactions,
  compareQuantumTransactions,
  simulateQuantumBudget,
  planQuantumBudget,
} from "@qavvi/capsules/quantum";

export function checkSwap(record, expectedWire, priorState, swapPolicy) {
  const result = measureQuantumTransactions([record], {
    checks: [{ expectedWire, priorState, swapPolicy }],
    requireAuthorization: true,
    headroomBps: 1000,
    maxUnits: 260000,
  });
  if (!result.passes) throw Error(result.violations.join(" "));
  return result.budget.recommendedLimit;
}

export function checkNativeBuild(before, after) {
  return compareQuantumTransactions(before, after, {
    requireAuthorization: true,
    minSamples: 16,
    maxRegressionBps: 200,
    maxUnits: 20000,
  });
}
```

Use `auditQuantumTransaction(record, checks)` for a single report. For a Vector comparison, supply `baselineChecks` and `currentChecks` in the same order as each set of records. `planQuantumBudget(samples, options)` and `compareQuantumBudgets(before, after, options)` work on CU values. `simulateQuantumBudget(wire, { samples: 3 })` is the only network call.

Signatures authenticate the signed message. RPC-reported CU, balances and execution remain claims of that RPC. Replaying supported balance arithmetic does not establish inclusion or consensus finality. For a swap, separately check [Vector settlement](vector-settlement.md).
