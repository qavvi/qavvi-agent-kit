# Solana post-quantum readiness

[Open the test bench](https://qavvi.xyz/readiness) · [Compare 32 paired payments](https://qavvi.xyz/benchmark) · [Get a signed Edgenet payment](https://qavvi.xyz/benchmarks/readiness-transfer.json)

Use a serialized **signed** Solana transaction or a base64 `getTransaction` result. Keep private keys, wallet export files and seed phrases out of every input. Inspection, local replay and projection run offline. A transaction may expose sensitive details even after it expires.

[Verify consensus separately](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/consensus.md) if you have authenticated stake, validator votes and a block inclusion proof. The Edgenet RPC example below has no such evidence.

Capsules 0.38.0 adds checks for transaction IDs, fee payers, SOL orders, sender signatures, fee ceilings and file digests. It also adds `--gate-network`. Run the `node cli/readiness.mjs` examples from the Agent Kit root after `npm ci`. In an npm project, use `npx --no-install qavvi-readiness` with the same options and paths to your own files.

For a signed v2 transaction, use the [Wallet Compatibility Lab](../tests/interop/wallet-lab/README.md) to compare Capsules, Solana Kit and web3.js offline. Import `verifyWalletCompatibility` from `@qavvi/capsules/wallet-lab` and supply the [preview libraries](../tests/interop/wallet-lab/package.json) from your app.

## Verify a v1 transaction

Capsules 0.38.0 supports [SIMD-0385](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0385-transaction-v1.md) envelopes up to 4,096 bytes. To inspect the envelope in a base64 JSON record without checking execution, install `@qavvi/capsules@0.38.0` and run `npx --no-install qavvi-readiness node_modules/@qavvi/capsules/examples/quantum-readiness/evidence/rpc/06-swap.json --wire-only`. The fee payer is Ed25519. Use [the Vector verifier](vector.md) for the separate authorization inside the transaction. Use the [compute toolkit](quantum.md) to measure CU and compare builds offline.

### Check an archived v1 result

Capsules 0.38.0 reads the original decimal strings in saved v1 results. Omit `--wire-only` to check the archived balances offline.

```sh
npx --no-install qavvi-readiness node_modules/@qavvi/capsules/examples/quantum-readiness/evidence/rpc/06-swap.json
```

The devnet swap reports a fee of 5,000 lamports and 233,797 compute units at slot 535,977,736. The CLI verifies the envelope signature and checks that the reported lamport changes reconcile with the fee. It leaves `embeddedAuthorizationsChecked` and `rpcFinalized` false. The Vector program result stays `reported-only`, so adding `--require-replay` exits 1.

For v1 snapshots, `verifyReadinessExecution` accepts safe integers or canonical unsigned decimal strings for slot, fee, optional compute units and pre/post lamport balances. Leading zeros, fractions, signs and values above `9007199254740991` fail. Other versions still require numbers in this reader. The Edgenet simulation, live lookup, local VM and rehearsal commands do not support v1. With signed bytes, `--rpc` rejects v1 locally. With `--id`, the CLI sends the ID to Edgenet and can only reject v1 after receiving the transaction.

### Read a saved result without losing precision

The CLI uses `parseReadinessRecord` for JSON files and `--record`. Pass the original UTF-8 bytes to the reader. Calling `JSON.parse` first can discard a repeated key or round a fraction to an integer. An object passed directly to `verifyReadinessExecution` cannot reveal those changes.

This checkout adds a check for the optional top-level `transactionIndex` beyond Capsules 0.38.0. Omit it or use `null` if the position is unknown. Zero means the first transaction. Otherwise supply a nonnegative safe integer. Only saved v1 records in this reader may also use canonical decimal strings such as `"0"`. The parser preserves the original value. The position comes from the provider and cannot prove block inclusion or finality.

Save the base64 `getTransaction` result without the JSON-RPC envelope. Files may contain up to 512 KiB and 32 levels of objects and arrays. Each object must have unique keys after decoding escapes.

The reader checks the original spelling of numbers in these fields at every depth. Use unsigned safe integers without fractions or exponents.

* Transaction fields include `slot`, `transactionIndex`, `version`, `fee`, `computeUnitsConsumed` and `loadedAccountsDataSize`.
* Balance fields include `accountIndex`, `decimals` and entries in `preBalances` and `postBalances`. SPL display amounts can be fractional.
* Inner instruction fields include `index`, `programIdIndex`, `stackHeight` and numeric entries in `accounts`. A fractional account index can otherwise round to a valid account number during parsing.

The reader returns `{ wire, record }`. Decoding alone verifies no signatures. Compare the record with your own signed bytes using `verifyReadinessExecution`. It checks both `signature` and `transactionId` when present. With `--wire-only`, the CLI still checks file bounds and unique keys, then discards execution fields and checks only the signed transaction. These offline checks cannot establish inclusion or finality.

### What a replay needs

The record itself must supply `version`, `slot`, the base64 `transaction` pair and `meta`. The metadata must include `fee`, `err`, `preBalances` and `postBalances`. A successful result needs an explicit `"err": null`. A missing `err` leaves the outcome unknown and stops replay, even if `status` says `Ok`. Every expected balance needs its own entry. If `computeUnitsConsumed` is absent, the readiness report shows `null`.

In this checkout, replay rejects a second field named `meta.error`, even if its value is null. For example, a record with `"err": null` and `"error": "AccountInUse"` cannot pass as a successful payment. A consistent failure in `meta.err` still produces a failed execution report. Wire-only inspection skips execution metadata.

Replay also checks a successful v1 or v2 record against any explicit signed compute limit. For example, the [Edgenet transfer](../benchmarks/readiness-transfer.json) signs a limit of 20,000 compute units and reports 150. Changing only the reported count to 20,001 makes replay fail, even if the balances match. A count equal to the limit passes this check. A missing count stays unknown. Capsules 0.38.0 predates these checks.

This checkout also checks `meta.loadedAccountsDataSize` independently of compute. The same transfer reports 149 bytes against a signed limit of 65,536. Reporting 65,537 bytes for a successful transfer fails replay even if the provider omits compute usage. Supply an unquoted integer from 0 to 4,294,967,295 bytes, including in v1 archives. Omit the field or use `null` for an unknown count.

The reader uses the [signed configuration mask](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0385-transaction-v1.md#transactionconfigmask) to distinguish a zero byte limit from an omitted limit. It checks the ceiling only on success, when the v1 or v2 message explicitly sets it. It checks number formats even on failures and never infers a network default. The byte count comes from the provider.

These checks also apply to [transfer fee ceilings](#check-a-sol-transfer-against-a-fee-ceiling). JavaScript properties inherited from a prototype cannot fill missing fields. Approving a file digest identifies the bytes you chose. It cannot supply missing evidence or authenticate a reported slot.

Use Node 22.13 or later. In a browser, checking numeric fields requires a JSON parser that provides the original number token through the reviver's `context.source`. The reader rejects numeric execution fields if the runtime omits this information.

The SDK's built-in `getTransaction` readers apply the same key and number checks to the full JSON-RPC response. The 32 KiB limit and 32 nesting levels include the envelope. A repeated `id` or `result` fails even when the last value matches the request. A single `result: null` still means the provider returned no record. Custom readers that return parsed objects must check the original response bytes themselves.

## Check a transaction in GitHub Actions

The [Solana Readiness Action](https://github.com/qavvi/solana-readiness-action) verifies signed bytes and checks the projected size with ML-DSA-44 signers. It runs on the job runner. Use a public, expired fixture or generate one with disposable test keys. Do not commit private transactions.

```yaml
name: Solana readiness
on: [pull_request]
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: qavvi/solana-readiness-action@v1
        with:
          transaction: fixtures/signed.bin
          min-free: '256'
```

Replace `fixtures/signed.bin` with a path inside your checkout. To test the migration in stages, set `require-ml-payer: 'true'` to check the fee payer or `require-ml: 'true'` to require ML-DSA-44 for all current signers.

[Our workflow](https://github.com/qavvi/qavvi-agent-kit/blob/main/.github/workflows/solana-readiness.yml) pins an exact Action revision and requires balance replay on a recorded transaction. A matching snapshot alone cannot establish consensus finality.

## Plan a signer migration in stages

A service can migrate its fee payer before every customer migrates their wallet. To check the service today and budget for the next step, run the following command with a signed two-signer transaction after installing Capsules 0.38.0.

```sh
npx --no-install qavvi-readiness signed.bin --require-ml-payer --signer-plan ML-DSA-44,Ed25519 --min-free 528
```

* `--require-ml-payer` checks the actual fee payer. An Ed25519 payer fails with `payer-not-ml`, even if the plan upgrades it. The stricter `--require-ml` checks all current signatures and reports `ed25519-present` for any Ed25519 signer.
* [Check the SOL sender separately](#check-the-sol-sender-separately) when the service pays the fee for a customer's transfer.
* `--signer-plan` takes one scheme per signer in signed order, payer first. Separate `Ed25519` and `ML-DSA-44` entries with commas and no spaces. Existing ML-DSA-44 signers must stay ML-DSA-44. Invalid plans exit 2.
* `--min-free` always applies to the full migration. An unresolved lookup table leaves both projections unavailable and fails the size check.

Run this JavaScript example from the Agent Kit checkout to reproduce the [Readiness Action's mixed transfer](https://github.com/qavvi/solana-readiness-action/blob/3cee198c45c465fc6646cd3134e08b903dc0bd97/README.md#plan-a-migration-in-stages) without a wallet or RPC.

```js
import { readFileSync } from "node:fs";
import { assessReadiness } from "qavvi-agent-kit/solana/readiness";

const path = "tests/interop/solana-kit/fixtures/mixed.json";
const rows = JSON.parse(readFileSync(path, "utf8"));
const original = rows.find((row) => row.name === "original");
const result = assessReadiness(Buffer.from(original.wireBase64, "base64"), {
  requireMlDsa44Payer: true,
  signerPlan: ["ML-DSA-44", "Ed25519"],
  minFreeBytes: 528,
});
console.log(result.inspection.feePayerScheme, result.passesPolicy); // ML-DSA-44 true
console.log(result.signerPlan.projection.remainingBytes); // 4197
console.log(result.inspection.projection.remainingBytes); // 528
```

The synthetic transaction uses 3,995 bytes. Migrating the sender increases the estimate to 7,664 bytes. Requiring 529 free bytes fails the check even though the intermediate plan fits. These estimates leave the signed bytes unchanged and establish no network activation or execution.

## Reproduce the example

Use Node 22.13 or later in a clean project. The archive is a raw [RPC transaction result](https://solana.com/docs/rpc/http/gettransaction). The public example used disposable addresses. The ML-DSA-44 signer paid 5,000 test lamports and transferred 1,000,000 test lamports in slot 851974.

```sh
npm install @qavvi/capsules@0.38.0
curl -fsSL https://qavvi.xyz/benchmarks/readiness-transfer.json -o transfer.json
shasum -a 256 transfer.json
npx --no-install qavvi-readiness transfer.json --require-ml --require-replay
```

Compare the digest with the [published checksum](https://github.com/qavvi/qavvi-agent-kit/blob/main/benchmarks/SHA256SUMS). For a fresh, read-only lookup, use the ID derived from the signed transaction. The pinned test cluster can reset or prune history.

```sh
npx --no-install qavvi-readiness --id 156bbff38a6f13cb9ca1de20ba3fafb71f2180836cd18a35db67d9a85e0879ea --save-record fresh.json
```

## Match a file to a known transaction ID

Use `--expect-id` to check a transaction ID you saved independently, for example in a payment log. Two genuine transfers can both pass a balance check. Pinning the ID lets you reject the wrong transfer even if the entire file was replaced. Keep the expected ID outside the submitted file and outside an untrusted pull request.

Run this offline from the repository root.

```sh
node cli/readiness.mjs examples/solana/public-payment/transaction.json \
  --expect-id 4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF \
  --require-replay
```

The archived mainnet example reports a transfer of 47,729,801 lamports and `rpcFinalized: false`. The check verifies the envelope and recomputes the transfer from recorded balances. The ID alone cannot authenticate the file, network, starting balances, block inclusion or finality. For an exact byte comparison supply your own signed binary and `--record`.

Use the first signature in base58 for legacy, v0 and v1, or the lowercase hexadecimal message ID for Edgenet v2. The SDK accepts `assessReadiness(wire, { expectedTransactionId })`. It throws on a mismatch or an explicitly supplied `undefined`. A successful comparison includes `policy.expectedTransactionId` in the report.

The CLI checks the ID even with `--wire-only`, which ignores record labels and execution. A mismatch exits 2 before any RPC read, simulation or file write. Combining the flag with `--id` is invalid because that option looks up a transaction on Edgenet instead of checking a local file.

## Keep the same fee payer across transactions

For an app that sponsors fees, each request has its own transaction ID. Two transfers can have valid ML-DSA-44 signatures and the same size while using different sponsors. Use `--expect-fee-payer` to require a particular account in the first signed position. A second signer, an unsigned label or a planned signer cannot satisfy this check.

The example uses the archived Edgenet payer. In your application, set `REVIEWED_SPONSOR` from your own configuration, independently of the submitted file.

```sh
REVIEWED_SPONSOR=DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL
node cli/readiness.mjs benchmarks/readiness-transfer.json \
  --expect-fee-payer "$REVIEWED_SPONSOR" --require-ml-payer --require-replay
```

The archived Edgenet transfer passes with its original sponsor. The CLI reports `policy.feePayerMatched: true` and uses labels such as `account[0]` for addresses in execution and VM results. The transaction ID remains visible. Arguments, raw files saved with `--save-record` and optional network requests can still reveal addresses. Omitting the flag preserves the usual report.

Use a local file, including with `--wire-only`. A missing, malformed or mismatched pin exits 2 before any optional RPC call, simulation or write. Combining this flag with the network lookup `--id` is invalid. Add `--expect-id` when only one specific transaction should pass.

In the SDK, `assessReadiness(wire, { expectedFeePayer })` throws on a mismatch or an explicitly supplied `undefined`. Keep SDK results out of logs because the inspection and returned policy contain addresses. A match identifies the signer of those bytes. Check the payment terms, current authority and settlement separately.

## Match a single SOL transfer to an order

A sponsor can pay fees for many unrelated orders. Check who signed as the sender, who receives the SOL and the exact number of lamports. Take those values from the approved order, independently of the submitted transaction.

Run the archived Edgenet example offline from the repository root.

```sh
node cli/readiness.mjs benchmarks/readiness-transfer.json \
  --expect-sender DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL \
  --expect-recipient H6JENrXn4t75FSeYDHMxUBYQdTPQp1twK3YzRNpqA7sK \
  --expect-lamports 1000000 --require-replay
```

This reports `policy.solTransferMatched: true`. Change the amount to `1000001` and the CLI exits 2 before any optional RPC request, simulation or file write. Supply all three flags together with a local input. They also work with `--wire-only` or a separate `--record`. A remote `--id` lookup cannot use them.

In the SDK, pass `assessReadiness(wire, { expectedSolTransfer: { sender, recipient, lamports } })`. Use distinct nonzero base58 addresses and a positive decimal u64 **string** such as `"1000000"`, with no leading zeros. Invalid or mismatched terms throw. The SDK returns the checked terms in `policy.expectedSolTransfer`. The CLI substitutes account indices for addresses. Execution reports can still include amounts and transaction IDs, and saved RPC files retain addresses.

The check accepts one direct System Program transfer. The sender signs and can pay the fee or have a separate signer sponsor it. Only these signers, the writable recipient and the read-only System Program may appear. Extra instructions, swaps and address lookups fail this check. Use `--expect-fee-payer` to require a particular sponsor.

Matching the signed instruction leaves fees, total debit, execution and settlement unchecked. A failed transaction can still match an order. Check the execution result and enforce your own fee and duplicate-payment rules before crediting anyone.

## Check the SOL sender separately

A sponsor can pay the fee with an ML-DSA-44 signature while the wallet sending SOL still signs with Ed25519. To require the wallet to migrate, add `--require-ml-sender` to the [direct transfer check](#match-a-single-sol-transfer-to-an-order).

Try the archived Edgenet transfer from the repository root. The sender pays its own fee. The result includes `solSenderScheme: "ML-DSA-44"` and `ok: true`.

```sh
node cli/readiness.mjs benchmarks/readiness-transfer.json \
  --expect-sender DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL \
  --expect-recipient H6JENrXn4t75FSeYDHMxUBYQdTPQp1twK3YzRNpqA7sK \
  --expect-lamports 1000000 --require-ml-sender
```

This signed synthetic example uses a separate sponsor. Both signers fit the projected ML layout. The sender fails the signature requirement.

```js
import { readFileSync } from "node:fs";
import { assessReadiness } from "qavvi-agent-kit/solana/readiness";

const path = "tests/interop/solana-kit/fixtures/mixed.json";
const fixture = JSON.parse(readFileSync(path, "utf8")).find(row => row.name === "original");
const result = assessReadiness(Buffer.from(fixture.wireBase64, "base64"), {
  expectedSolTransfer: {
    sender: "Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew",
    recipient: "79cu2QNvp92chEmBhBgcUfERDT9KHnUcr8eiJb5WzKML",
    lamports: "1",
  },
  requireMlDsa44Sender: true,
  requireMlDsa44Payer: true,
  signerPlan: ["ML-DSA-44", "ML-DSA-44"],
});
console.log(result.inspection.feePayerScheme, result.solSenderScheme); // ML-DSA-44 Ed25519
console.log(result.passesPolicy, result.issues.join(",")); // false sender-not-ml
```

The SDK and CLI report `solSenderScheme` only after the signed instruction matches all three order terms. Missing or mismatched terms throw in the SDK and exit 2 in the CLI. When both roles require ML-DSA-44, an Ed25519 signer covering both produces `payer-not-ml` and `sender-not-ml`. With `--require-ml` the single issue `ed25519-present` covers all signers. The order is still required if the sender flag is set.

With `--require-ml-sender`, a local signature policy or size failure exits 1 and skips optional RPC calls, record saves, VM replay and simulation. The CLI still checks any supplied local record. A passing signature check alone says nothing about execution or settlement. The [Readiness Action](https://github.com/qavvi/solana-readiness-action/blob/6df0eb8017ae2663b79bb60874e9011e74b9acde/README.md#check-the-sol-sender-separately) supports the same role checks in CI.

## Check a SOL transfer against a fee ceiling

Provide the approved fee payer, sender, recipient and amount independently of the transaction. Add an inclusive fee ceiling in lamports. The check requires a successful direct SOL transfer in the supplied record and replays all account balances, including the fee.

Run this archived Edgenet example offline from the repository root.

```sh
node cli/readiness.mjs benchmarks/readiness-transfer.json \
  --expect-fee-payer DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL \
  --expect-sender DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL \
  --expect-recipient H6JENrXn4t75FSeYDHMxUBYQdTPQp1twK3YzRNpqA7sK \
  --expect-lamports 1000000 --max-fee-lamports 5000
```

The record reports a 5,000 lamport fee. The sender pays that fee and transfers 1,000,000 lamports. Both debit fields in `execution.transferBudget` therefore describe the same 1,005,000 lamport debit. **Do not add them together.** When `sponsored` is true, the fee payer pays only the fee and the sender pays only the transfer amount.

Change the ceiling to `4999` and the CLI exits 2 without emitting a report. Use a positive decimal u64 string without leading zeros. A wire alone, `--wire-only` and `--id` cannot supply the required evidence. You can also use signed bytes with a separate `--record` or explicitly request an Edgenet read with `--rpc`. A mismatch stops the CLI before saving a record, running a VM or sending a simulation. Migration and signer policies still apply separately.

In the SDK, pass the original signed bytes and the record returned by `parseReadinessRecord`.

```js
const transferBudget = {
  expectedFeePayer,
  expectedSolTransfer: { sender, recipient, lamports: "1000000" },
  maxFeeLamports: "5000",
};
const report = verifyReadinessTransferBudget(wire, record, transferBudget);
console.log(report.transferBudget.feePayerDebitLamports);
```

Import the verifier from `@qavvi/capsules/readiness` in the 0.38.0 build. For an explicit Edgenet read, `fetchReadinessExecution(wire, { transferBudget })` checks the signed order before disclosing the transaction ID. Both functions throw on mismatched terms, failed replay or excess fees.

The existing replay rules require 5,000 lamports per signature plus any supported signed priority fee. The ceiling can only narrow that check. A saved record cannot prove execution, finality or settlement. The Edgenet read relies on its RPC provider.

## Compare two observations of one SOL transfer

Two records can show the same debit while disagreeing about the payer's starting balance. In this checkout, `verifyReadinessTransferPair` replays both records against your original signed bytes and the same approved order and fee ceiling. Build and install the local Capsules package to use this function. The published 0.38.0 package predates it.

Supply two base64 `getTransaction` results as separate UTF-8 files. Pin each file independently before parsing it. Use the approved transfer budget from the preceding example.

```js
import { parseReadinessRecord, verifyReadinessTransferPair } from "@qavvi/capsules/readiness";

const first = parseReadinessRecord(firstBytes);
const second = parseReadinessRecord(secondBytes);
const match = verifyReadinessTransferPair(
  signedWire, first.record, second.record, transferBudget,
);
console.log(match.solReferenceMatched, match.slot, match.transactionIndex);
```

Both records must describe one successful direct SOL transfer with the same signature bytes, slot, transaction position, fee, reported compute, loaded account data size and every account's starting and ending lamport balances. Use numeric fields for this comparison, even for v1 archives. An omitted or null position, compute count or byte count matches another unknown value. Zero is a known value. Differences in provider logs do not affect the result.

The function throws on disagreement and makes no network calls. Matching copies of one file also pass. The result leaves `independentSourcesVerified` and `rpcFinalized` false. For a block and signature status check on archived mainnet payments, use the [public payment verifier](mainnet-payments.md#check-a-completed-public-transfer).

## Pin the exact transaction and record files

Editing the recorded slot or balances leaves the transaction ID and fee payer unchanged. To catch those edits, keep SHA-256 digests from independently reviewed files outside the submitted change. Run this example offline from the 0.38.0 source root.

```sh
node cli/readiness.mjs benchmarks/readiness-transfer.json \
  --transaction-sha256 4d7cba9633dffaa285035452737f13502359b6197c573109f03c107d7e2b33a5 \
  --require-evidence-pins --require-replay
```

Either digest flag or `--require-evidence-pins` requires a pin for every local input. Keep `--require-evidence-pins` in CI so missing variables cannot disable the check. Use a local transaction file. `--id` is incompatible.

* Supply `--transaction-sha256` for the entire signed binary or JSON file, including whitespace. Even `--wire-only` pins the whole JSON file while ignoring execution.
* With a binary and `--record result.json`, also supply `--record-sha256` for the separate file. Omit this flag otherwise.

Use regular files with one hard link each. Pinned inputs cannot be symbolic links. Each digest must contain exactly 64 lowercase hexadecimal digits. A missing, malformed or mismatched pin exits 2 before any RPC call, simulation or file write. Pins cover only local inputs, including when using `--rpc` or `--simulate`.

The example exits 0 with `policy.transactionPinned` set to `true`. A matching separate record also sets `policy.recordPinned` to `true`. Matching bytes cannot establish the source of a record, the accuracy of its balances, execution or finality.

## Check your own application

Export the complete signed transaction bytes from your wallet integration. Pair them with a separate result to check what you actually signed. A self-contained snapshot alone cannot establish this relationship to your application.

```sh
# Local CI gate for a 256 byte margin after migration.
npx --no-install qavvi-readiness signed.bin --min-free 256
# Also require every current signer, including the fee payer, to use ML-DSA-44.
npx --no-install qavvi-readiness signed.bin --require-ml
# Read finalized execution from Edgenet. Save the RPC result without overwriting files.
npx --no-install qavvi-readiness signed.bin --rpc --save-record result.json
# Match your signed bytes to the saved record without RPC access.
npx --no-install qavvi-readiness signed.bin --record result.json --require-replay
```

Exit 0 passes the selected policy. Exit 1 means execution or simulation failed, the projection was unavailable or exceeded the size budget, or a requested condition did not hold. Exit 2 means the check could not complete. CI logs include public transaction identifiers. Use a protected log for private tests.

- **Signed bytes.** Verify envelope signatures, including the fee payer, for supported legacy, v0, v1 and v2 transactions. The parser rejects ambiguous layouts and unsupported versions. A signature does not identify the cluster.
- **Projected size.** The SDK estimates an all-ML-DSA-44 v2 layout at 3,734 bytes per signer with an 8,192 byte limit. For v1, the estimate preserves the full message length including embedded signatures. For a legacy or v0 message, the estimate preserves the static key count and instruction payloads and includes a v2 header, instruction descriptors and compute configuration. Resolve lookup tables and rebuild before measuring those transactions. Account rederivation, program support and fee changes need separate integration work. See [Solana's activation page](https://solana.com/upgrades/post-quantum-transaction-signing).
- **Balance checks.** Given the recorded starting state, recompute deltas from supported signed System Program transfers and the [specific Edgenet exchange](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/edgenet-swap.md). Other programs, unresolved lookups and failed executions stay explicitly reported-only. Require `--require-replay` to reject those. Unsafe JSON integer balances fail closed.
- **Trust boundary.** A local record does not establish its provenance. A live read compares exact signed bytes against the pinned Edgenet RPC and relies on that service for finalized status, starting state and inclusion. Neither mode checks validator votes or the historical bank. The [draft finality verifier](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality-settlement.md) requires separate evidence.

## Check local policy before sharing a transaction

Use `--gate-network` with a local file to decide whether the CLI may contact Edgenet. The flag itself makes no requests.

Try this from the Agent Kit checkout. The archived transfer cannot leave the entire 8,192 byte budget free, so the command exits 1 with `insufficient-room`. It checks the saved balances and skips simulation.

```sh
node cli/readiness.mjs benchmarks/readiness-transfer.json \
  --gate-network --min-free 8192 --simulate 1
```

For your own signed bytes, `qavvi-readiness signed.bin --gate-network --require-ml-payer --rpc --require-replay --simulate 1` makes two separate disclosure decisions.

1. If a signer or size requirement fails, the CLI withholds the transaction ID and skips both lookup and simulation. It still checks supplied records. A skipped lookup creates no file and cannot feed a VM replay. The gate rejects `--id` before any request because the CLI needs local bytes first.
2. If local policy passes, `--rpc` sends the ID to fetch evidence. A failed execution or a missing required balance replay then blocks simulation. This also applies to a local record. A completed lookup can still save a requested record. A permitted simulation exposes accounts and instruction data to Edgenet.

Gated reports include `networkGate.rpc` and `networkGate.simulation`. Each is `not-requested`, `skipped` or `completed`. A completed call can report a failed transaction. Check `ok` and the exit code. For offline use, omit `--rpc`, `--id` and `--simulate`.

The [local VM compute ceiling](#limit-local-vm-compute) enables this gate automatically. Without either flag, a failed payer, all-signer or size check alone can still run requested network diagnostics. The [sender policy](#check-the-sol-sender-separately) retains its own restrictions.

## Benchmark without submitting

```sh
npx --no-install qavvi-readiness transfer.json --simulate 5
```

The SDK verifies the original transaction locally and removes transaction signatures from a copy before [simulation](https://solana.com/docs/rpc/http/simulatetransaction). The public Edgenet endpoint sees account keys, instruction data and any signatures embedded in instructions. The RPC replaces the blockhash and skips signature checks. This measures client round trips and reported compute units against current Edgenet state. Programs, accounts and balances from other networks may be absent. Historical transactions can fail on current balances. Failed trials are counted and excluded from latency and compute percentiles. There is no settlement or finality measurement in simulation.

A conflicting network ID or simulation result stops the entire benchmark. For example, a reply containing both `"err":"AccountNotFound"` and `"err":null` cannot count as a success. This checkout also stops when a successful simulation reports usage above either the signed compute limit or the signed account data limit, even after earlier samples passed. The readiness and quantum CLIs exit 2 without printing a partial report. A single, well-formed execution failure still counts as a failed trial.

The benchmark checks the original JSON for duplicate keys, including escaped names, within 4 KiB for network identity and 64 KiB for simulation. Both allow up to 32 levels. Numeric `slot`, `unitsConsumed`, `fee`, `Custom` and numeric entries in `InstructionError` must be unsigned safe integers written without fractions or exponents. The Edgenet rehearsal and devnet payment command also check simulation replies before submission. These checks cannot establish whether the provider reported the true result.

Run the offline regressions from the Agent Kit checkout with `node --test tests/readiness-simulate.test.mjs tests/readiness-rehearsal.test.mjs tests/capsule-devnet-run.test.mjs`.

The following example uses the [byte reader](#read-a-saved-result-without-losing-precision) in Capsules 0.38.0.

```js
import { readFileSync } from "node:fs";
import {
  assessReadiness, benchmarkEdgenet, parseReadinessRecord, verifyReadinessExecution,
} from "@qavvi/capsules/readiness";

const wire = readFileSync("signed.bin");
const policy = assessReadiness(wire, { minFreeBytes: 256 });
if (!policy.passesPolicy) throw Error(policy.issues.join(", "));
const { record } = parseReadinessRecord(readFileSync("result.json"));
const outcome = verifyReadinessExecution(wire, record);
if (!outcome.balanceReplayVerified) throw Error("Require local balance checks");
// Only for test transactions you intend to disclose to Edgenet.
const simulation = await benchmarkEdgenet(wire, { samples: 3 });
if (simulation.failed) throw Error("Review simulation failures");
```

## Send a fresh test payment

The separate rehearsal module is the only write path in this tool. It creates two disposable ML-DSA-44 addresses and requests public test funds. With explicit opt-in, it signs a new System Program transfer between those addresses, simulates it with signature verification, sends once with preflight enabled and checks the exact finalized transaction and deltas. A small reserve allows follow-up simulations. The original accounts, instructions and signatures are never used for sending. An imported simple payment can supply only its integer amount from 1,000,000 to 10,000,000 test lamports. The SDK accepts no custom destination, RPC URL, seed or wallet. Mainnet is outside the tool.

In this checkout, the rehearsal requires a simulation count from 1 to 20,000 CU before it can submit the transfer. The [settlement reader](edgenet.md) checks any reported execution count separately against the same signed limit. If that check fails after submission, look up the original transaction ID. The transfer may already have executed. The rehearsal never retries the send. Capsules 0.38.0 predates these limit checks.

```js
import { rehearseEdgenetTransfer } from "@qavvi/capsules/readiness/rehearsal";
import { writeFileSync } from "node:fs";

const run = await rehearseEdgenetTransfer({
  sendOnEdgenet: true, lamports: 1_000_000,
  onStage(stage, id) { if (stage === "sending") console.log(id); }
});
writeFileSync("payment.json", JSON.stringify(run.record), {flag:"wx",mode:0o600});
```

If submission is uncertain, check the announced ID with `--id` before doing anything else. Timings are local observations. The public dashboard does not collect your runs. See the [paired runner](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/benchmark.md) for repeated, matched, real test payments.


## Run the System Program locally

Install the optional native VM in the same clean project. Run a supported single-signer, single-instruction SOL transfer against the supplied starting balances.

```sh
npm install litesvm@1.6.4 @solana/kit@8.7.0
npx --no-install qavvi-readiness transfer.json --replay
```

Check `vm.balancesMatch` and `vm.method`. For the supported v2 payment, Capsules verifies the original ML-DSA-44 signature locally, then constructs the equivalent legacy System Program transfer for LiteSVM. The VM executes the transfer with the same payer, recipient and amount. VM signature checks are disabled for this translation. The original signature remains mandatory in Capsules. Legacy and v0 use their original bytes. Historical blockhash freshness is disabled. This checks the fee and balance outcomes under the local runtime using the supplied starting balances. It cannot reproduce Edgenet's native signature costs, prove inclusion, confirm historical account state or simulate arbitrary programs. Use `--require-replay` for the lighter balance calculation, or `--replay` to require this local execution.

### Limit local VM compute

Use `--max-vm-compute-units` to catch changes in the cost of replaying a fixed transfer. After installing the optional packages above, run this offline check on the bundled example.

```sh
npx --no-install qavvi-readiness node_modules/@qavvi/capsules/benchmarks/readiness-transfer.json \
  --transaction-sha256 4d7cba9633dffaa285035452737f13502359b6197c573109f03c107d7e2b33a5 \
  --require-ml --replay --max-vm-compute-units 150
```

LiteSVM 1.6.4 measures 150 compute units for this **legacy reconstruction** of an Edgenet v2 transfer. Check `vm.method` before comparing runs. This figure excludes native v2 signature costs. The archived RPC value in `execution.computeUnitsConsumed` can differ or be absent. Only `vm.vmComputeUnitsConsumed` counts toward this ceiling.

* The example exits 0 with `policy.maxVmComputeUnits` set to 150 and `vm.computeWithinLimit` true. A limit of 149 exits 1 with `vm-compute-limit-exceeded`. Require `ok` too. A signer or size check can fail independently and the sender policy can skip VM execution entirely.
* Supply a decimal integer from 0 to 9007199254740991 without signs or leading zeros. Zero enforces a zero budget. Use `--replay` and [pin every input](#pin-the-exact-transaction-and-record-files). Supply one full JSON record or signed bytes with a separate `--record`. Incompatible options (`--wire-only`, `--rpc`, `--id`), missing pins, unsupported VM transfers and missing measurements exit 2.
* The limit automatically [gates network access](#check-local-policy-before-sharing-a-transaction). An optional `--simulate` can send data to Edgenet only after all local checks pass. Omit it to stay offline.
