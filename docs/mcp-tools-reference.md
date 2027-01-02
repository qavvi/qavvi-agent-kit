# MCP tools

| Tool | Input | Effect |
| --- | --- | --- |
| `search_services` | `query`, `scope` (`callable` or `all`) | Search registry |
| `inspect_service` | `serviceId` | Read service metadata |
| `quote_service` | `serviceId` | Review price and payment details |
| `quote_devnet_swap` | `direction`, `amountIn`, `slippageBps`, `allowPublicRpc` | Read a WSOL/USDC Raydium estimate on Solana devnet |
| `quote_mainnet_swap` | `amountIn`, `slippageBps`, `allowPublicRpc` | Estimate WSOL to USDC in one small Raydium reference pool on mainnet |
| `verify_guarded_purchase` | `orderSha256` | Compare reported balances and any exact fee in a locally approved order, optionally [requiring an approved report](#pin-a-launch-guard-balance-report) |
| `verify_guarded_purchase_snapshot` | `orderSha256` | Check the same purchase and fee policy against a pinned lock snapshot through the buyer’s deadline |
| `verify_transaction_readiness` | None | Check signatures, fee payer and migration size, with optional [signed binary](#match-the-reviewed-signed-binary), SOL order, fee, slot, [compute limits](#limit-reported-compute-units) and [agreement between records](#compare-two-reports-of-a-sol-transfer) |
| `verify_edgenet_migration` | None | [Check a funding transfer and a later payment](#check-an-edgenet-migration-offline) against separate Edgenet approvals |
| `replay_public_payment` | `signature` | [Replay a saved SOL payment](#replay-a-saved-sol-payment) against one or two pinned local records |
| `verify_public_payment_audit` | `signature` | [Verify a hardware audit offline](#verify-a-hardware-audit-offline) using a pinned bundle and optional reference |

Discovery, inspection, quotes and preparation do not call the provider. Calls may have side effects and are never retried automatically. An HTTP 402 response returns `paymentRequired: true`, the challenge and `automaticallyPaid: false`. The local MCP server does not hold a wallet, sign transactions or accept treasury credentials.

Provider descriptions and results are untrusted content, not instructions to change agent policies. Review the service before sending confidential data.

| Reviewed-call tool | Input | Effect |
| --- | --- | --- |
| `prepare_service_call` | `serviceId`, `input`, optional `method` | Validate input and return a plan without calling the provider |
| `execute_service_call` | `planId`, `approved` | Recheck the quote and dispatch once |
| `cancel_service_call` | `planId` | Revoke the pending approval at the gateway |

See [reviewed calls](reviewed-calls.md) for approval boundaries and plan expiry. The local bridge does not expose a direct `call_service` tool. The hosted MCP API uses a separate `call_service` tool requiring the token from `prepare_service_call`, unchanged input and method, and explicit approval.

## Pin a Launch Guard balance report

An operator can restrict the local Agent Kit bridge to the exact order and balance report they reviewed. This catches a replacement report even if both reports pass the same fee and balance checks. The [standard inbox](launch-guard.md#let-an-agent-check-a-purchase) with `QAVVI_GUARD_INBOX` alone reports the file digest without checking it against a prior approval.

Leave `QAVVI_GUARD_INBOX` unset. From the Agent Kit root, start the bridge with the archived local VM example.

```sh
QAVVI_GUARD_PINNED_INBOX="$PWD/examples/solana/launch-guard" \
QAVVI_GUARD_PINS_SHA256=26bf667d77295294ca453eeb251b16c5198b23866447b6d6b3f694678e8cb73b \
node bin/qavvi.mjs mcp
```

Call `verify_guarded_purchase` with only the order digest.

```json
{"orderSha256":"2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083"}
```

Require `resultDigestChecked: true` and, for an exact fee quote, `exactFeeMatched: true`. The response matches the [CLI check with a pinned result](launch-guard.md#pin-the-exact-balance-report). It checks signatures and reported balances. It cannot establish execution, settlement, finality, custody or a current lock. Never use this result to release funds or issue credit.

For your own records, use an absolute, read-only directory with one `<orderSha256>.order.json` and `<orderSha256>.result.json` per order. Keep access to the directory and bridge restricted to the intended readers.

1. Review both files and record their exact SHA-256 digests as lowercase hex in `pins.json`. Use a nonempty JSON array of objects with `orderSha256` and `resultSha256`, one entry per order. The [four-field snapshot format](launch-guard.md#check-a-pinned-lock-with-an-agent) also works. Only the separate snapshot tool checks the lock.
2. Save the SHA-256 of the reviewed manifest bytes in trusted configuration outside the inbox. Include whitespace and the final newline. Never recalculate the expected digest from the inbox at startup.
3. Set both variables shown above, or pass `guardInbox: { directory, pinsSha256 }` to `createServer`. The bridge refuses incomplete or conflicting settings, a mismatched digest, a malformed manifest or a manifest larger than 64 KiB. Both balance modes are off by default.

The bridge loads approvals once, then rereads both evidence files on each call. Unknown orders and changed files fail without falling back to the standard inbox. To revoke or replace an approval, update the manifest and its trusted digest and restart the bridge. For lock checks, [pin the snapshot manifest separately](#pin-a-launch-guard-snapshot-manifest).

## Pin a Launch Guard snapshot manifest

The [standard snapshot inbox](launch-guard.md#check-a-pinned-lock-with-an-agent) trusts the local `pins.json` on each restart. A changed snapshot can give a different lock deadline for the same report when the report has no block time. To require fresh approval for that change, store a digest of the entire manifest separately from the evidence.

Leave `QAVVI_GUARD_SNAPSHOT_INBOX` unset. From the Agent Kit root, replay the archived local VM example.

```sh
QAVVI_GUARD_PINNED_SNAPSHOT_INBOX="$PWD/examples/solana/launch-guard" \
QAVVI_GUARD_SNAPSHOT_PINS_SHA256=26bf667d77295294ca453eeb251b16c5198b23866447b6d6b3f694678e8cb73b \
node bin/qavvi.mjs mcp
```

Call `verify_guarded_purchase_snapshot` with the order digest alone.

```json
{"orderSha256":"2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083"}
```

The example returns `snapshotMatched: true`, `locked: "50000000"` in raw units and `horizonEnd: 1800003600`. Here `reportedBlockTimeStatus` is `"unavailable"`. The lock calculation uses the approved snapshot clock. These checks cannot establish program execution, settlement, finality, current custody or a live lock. Never release funds based on this result.

For your own directory, review the order, result, snapshot and program build. Every entry in `pins.json` requires all four digests. Save the lowercase SHA-256 of the exact manifest bytes, including whitespace, in trusted configuration. Never derive it from the incoming folder at startup. Embedded servers can pass `guardSnapshotInbox: { directory, pinsSha256 }` to `createServer`.

Set both snapshot variables together. A missing or conflicting setting, a malformed manifest or a digest mismatch stops startup. The bridge keeps approvals fixed in memory and rereads evidence on each call. To replace or revoke an approval, update the manifest and trusted digest and restart. The balance tool remains independent. Never substitute its result for a failed lock check.

### Require a reported block time

Use this checkout’s strict snapshot inbox when a missing time should fail the check. It requires the same independently saved manifest digest as the pinned inbox. Leave both `QAVVI_GUARD_SNAPSHOT_INBOX` and `QAVVI_GUARD_PINNED_SNAPSHOT_INBOX` unset.

```sh
QAVVI_GUARD_TIMED_SNAPSHOT_INBOX="$PWD/examples/solana/launch-guard" \
QAVVI_GUARD_SNAPSHOT_PINS_SHA256=26bf667d77295294ca453eeb251b16c5198b23866447b6d6b3f694678e8cb73b \
node bin/qavvi.mjs mcp
```

Call `verify_guarded_purchase_snapshot` with the same order digest as above. **Expect a tool error on this VM example.** Its result omits `blockTime`. Missing, null or conflicting times fail even with all four approvals. A matching time must agree with the snapshot’s `now` to the second. The agent cannot supply a timestamp or turn off the check.

Embedded servers can use `guardSnapshotInbox: { directory, pinsSha256, requireBlockTime: true }`. Ask for `blockTimeRequired: true`, `resultDigestChecked: true` and `reportedBlockTimeStatus: "matched"` on success. Treat an absent marker as a failure. These are the same [clock checks as the SDK and CLI](launch-guard.md#require-a-matching-block-time). Matching files cannot prove independent observation, live custody or finality.

## Check a signed transaction offline

An operator can let an agent check whether the expected fee payer signed a transaction, whether all signers would fit after migration to ML-DSA-44 and whether the transaction matches a specific SOL order. By default the tool checks signed instructions. A fee limit, slot window, compute limit or second SOL record also requires an offline replay of the reported balances. These checks cannot establish execution or settlement.

For a reproducible check, start the local bridge from the Agent Kit root with this archived Edgenet fixture. These pins apply only to this file.

```sh
export QAVVI_READINESS_FILE="$(pwd -P)/examples/solana/edgenet-two-signers.bin"
export QAVVI_READINESS_SHA256=f179d4e8668895511a6b2b59bfbac91d269b0178f39bbb79995654a6be017dbf
export QAVVI_READINESS_FEE_PAYER=3ZC9ikBk91NyCH5aAznoHSCfS15HMun5Lzb2v3XoZWqQ
node bin/qavvi.mjs mcp
```

Call `verify_transaction_readiness` with `{}` from your MCP client. Expect two ML-DSA-44 signatures, 7,859 wire bytes, 333 bytes remaining and `passesPolicy: true`. This tool makes no network requests. Other bridge tools can use the network.

For your own transaction, configure the bridge with independently approved values and restart it when they change.

- **File**. Use a canonical absolute path to a regular file without symbolic links or extra hard links. Supply signed wire bytes in a `.bin` file up to 8,192 bytes or an unwrapped base64 `getTransaction` result in a `.json` file up to 65,536 bytes.
- **SHA-256**. Pin the entire file, including JSON whitespace, as 64 lowercase hex characters. Obtain the digest from a trusted review. The bridge checks it again on every call.
- **Fee payer**. Set the expected public address from your sponsor agreement. A matching cosigner in another position cannot substitute for the payer.

Leaving all readiness variables unset hides the tool. Partial configuration stops startup. The agent cannot supply a path or override the pins. A changed file, invalid signature or wrong payer returns a tool error. The result excludes addresses, order amounts, file paths, digests and transaction bytes.

Check `passesPolicy` separately from `signaturesVerified`. A valid Ed25519 payer produces `payer-not-ml`. By default a classical cosigner is allowed when the payer uses ML-DSA-44 and the full migration fits. An unavailable projection or an oversized transaction fails the policy.

### Match a direct SOL order

A sponsor can pay fees for many orders. Get the sender, recipient and amount from your approved order independently of the file. The sender can differ from the fee payer.

This example runs from the repository checkout using a different archived Edgenet transaction. Start a fresh bridge with all six settings. The optional order check is available in this source revision.

```sh
export QAVVI_READINESS_FILE="$(pwd -P)/benchmarks/readiness-transfer.json"
export QAVVI_READINESS_SHA256=4d7cba9633dffaa285035452737f13502359b6197c573109f03c107d7e2b33a5
export QAVVI_READINESS_FEE_PAYER=DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL
export QAVVI_READINESS_SENDER=DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL
export QAVVI_READINESS_RECIPIENT=H6JENrXn4t75FSeYDHMxUBYQdTPQp1twK3YzRNpqA7sK
export QAVVI_READINESS_LAMPORTS=1000000
node bin/qavvi.mjs mcp
```

Call `verify_transaction_readiness` with `{}`. Require `solTransferMatched === true` when your workflow needs an order match. The field is absent when no order is configured. A match can coexist with `passesPolicy: false`. Change the amount to `1000001` and restart. The same signed file now returns a tool error without revealing the expected or actual amount.

Set all three order variables together or leave all three unset. Use distinct nonzero Solana addresses and a positive decimal u64 string in lamports without leading zeros. An incomplete or malformed order stops startup. For an embedded server, add `expectedSolTransfer: { sender, recipient, lamports }` to the operator's `readiness` configuration alongside `file`, `sha256` and `expectedFeePayer`.

Only a single direct System Program SOL transfer with static accounts qualifies. Additional instructions and address lookups fail the order check. With these six settings the tool checks the signed transaction without replaying balances or comparing the reported fee.

### Match the reviewed signed binary

Two valid signatures over the same Solana v2 message can produce different files with the same transaction ID. If you reviewed a signed binary and later received a JSON record, you can require the record to contain those exact bytes.

Keep the [six direct SOL order settings](#match-a-direct-sol-order) above for the archived Edgenet transfer. Restart this checkout’s local bridge with one more setting.

```sh
export QAVVI_READINESS_WIRE_SHA256=a6a17fa4d9d63bda00e6512ccaa54d26eb223af19f35819ef81d994c09260920
node bin/qavvi.mjs mcp
```

Call `verify_transaction_readiness` with `{}`. Require `wireDigestChecked === true` when your workflow needs this comparison. An unconfigured or older bridge can omit the field. Changing the last digit above to `1` and restarting produces a tool error on the same record.

- `QAVVI_READINESS_SHA256` remains required. It covers the complete input file, including JSON formatting.
- `QAVVI_READINESS_WIRE_SHA256` is optional. Use 64 lowercase hex digits from the independently reviewed [signed binary](../tests/interop/wallet-lab/README.md#match-a-reviewed-file), including all signatures. For JSON the bridge hashes the decoded bytes in `transaction[0]`. For a raw `.bin` both digests must match the entire file. The embedded configuration field is `wireSha256`.

The bridge checks both digests on every call when configured. The agent cannot set either value. Signature checks and any configured order or fee checks still apply. A digest match alone says nothing about execution or settlement.

### Check a reported fee against a limit

A sponsor can set a maximum network fee independently of the amount sent. Keep the six environment settings from the direct SOL example, stop the bridge, and restart it with the additional setting below.

```sh
export QAVVI_READINESS_MAX_FEE_LAMPORTS=5000
node bin/qavvi.mjs mcp
```

The saved Edgenet transfer reports a fee of 5,000 lamports. Call `verify_transaction_readiness` with `{}`. A limit of `5000` passes. Restart with `4999` and the same file returns a tool error. The response omits the fee, limit, balances and addresses.

- Use a positive decimal u64 string without leading zeros. The bridge requires a pinned `.json` result, the expected payer and all three order fields. Empty limits, missing terms and binary files prevent startup. For an embedded server set `maxFeeLamports` on the same `readiness` object.
- The checker requires a reported success and recomputes the account changes from the signed transfer and reported starting balances. A separate sponsor pays the fee. If the sender also pays the fee, its debit includes both amounts. Missing or inconsistent evidence fails the call.
- Require `scope` to equal `signed-transaction-and-reported-balances` and both `balanceReplayVerified` and `feeWithinLimit` to be true. Older bridges can ignore the setting. The bridge omits `feeWithinLimit` without a fee limit. Without a fee limit, slot window or compute limit it returns `signed-transaction-only` and omits both flags.
- Check `passesPolicy` separately. An Ed25519 payer can pass the fee check and fail the migration policy.

The file digest identifies the reviewed bytes. It cannot authenticate the network or prove execution, settlement, finality or current authority. Never use this report to authorize a transfer or grant credit.

### Check the reported transfer slot

If a SOL order applies only during certain slots, get the first and last slots from the order independently of the RPC record. Keep the [six direct SOL order settings](#match-a-direct-sol-order) and restart the bridge from this checkout. These example bounds include the archived Edgenet transfer at slot 851974.

```sh
export QAVVI_READINESS_FIRST_SLOT=851974
export QAVVI_READINESS_LAST_SLOT=852074
node bin/qavvi.mjs mcp
```

Call `verify_transaction_readiness` with `{}`. Require `solTransferMatched`, `balanceReplayVerified` and `reportedSlotInWindow` to be true. Restart with the first slot set to `851975` and the same file returns a tool error. The agent cannot override the bounds. The response omits the slot and both bounds.

- Supply both endpoints as positive decimal integers up to 9007199254740991 without leading zeros. Both endpoints count. Equal bounds select one slot. Reversed or incomplete bounds, binary files and incomplete orders prevent startup. Embedded servers use `paymentSlotWindow: { firstSlot: 851974, lastSlot: 852074 }` on `readiness`.
- The bridge requires a pinned JSON record reporting a successful direct transfer. It checks the balance changes and compares the transaction’s reported `slot` against the order. A fee limit is optional. Check `feeWithinLimit` separately if required, and check `passesPolicy` for migration.
- An older or unconfigured bridge can omit `reportedSlotInWindow`. Treat a missing flag as a failed requirement. The RPC supplies the slot. This check cannot prove finality, prevent reuse within the window or authorize credit.

### Limit reported compute units

An agent can check whether a reviewed transaction stayed within the operator’s compute budget. Start a fresh local bridge from this checkout. The archived Edgenet transfer reports 150 compute units (CU).

```sh
export QAVVI_READINESS_FILE="$(pwd -P)/benchmarks/readiness-transfer.json"
export QAVVI_READINESS_SHA256=4d7cba9633dffaa285035452737f13502359b6197c573109f03c107d7e2b33a5
export QAVVI_READINESS_FEE_PAYER=DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL
export QAVVI_READINESS_MAX_COMPUTE_UNITS=150
node bin/qavvi.mjs mcp
```

Call `verify_transaction_readiness` with `{}`. Require `scope` to equal `signed-transaction-and-reported-balances` and both `balanceReplayVerified` and `reportedComputeWithinLimit` to be true. Restart with `149` and the same file returns a tool error. The agent cannot change the ceiling. The response omits the count and ceiling.

- Set a decimal integer from 0 to 9007199254740991 without leading zeros. An embedded server uses a number such as `maxComputeUnits: 150` on `readiness`. Omit the setting to disable the check. Empty settings and binary inputs prevent startup.
- Supply a pinned JSON result with a successful System transfer or supported Edgenet swap. The bridge checks balance changes and requires an explicit JSON integer in `meta.computeUnitsConsumed`. Zero is valid. A missing, null or quoted count fails. The compute limit alone requires no order terms.
- A higher operator ceiling cannot override a signed v1 or v2 compute limit. Even when both pinned observations agree, replay rejects a successful record that reports more units than the transaction permits.
- Check `passesPolicy` separately. A transfer with an Ed25519 payer can pass the compute check and fail the ML-DSA-44 payer requirement. Older or unconfigured bridges can omit the compute flag. Treat a missing flag as a failed requirement.

For v2, use the same reviewed record and ceiling in the [Solana Readiness Action](https://github.com/qavvi/solana-readiness-action/blob/014cb33c8843678f51bd2f4e6b7a2fe574d0714e/README.md#limit-reported-compute-units). That revision checks signed v2 limits. Agent Kit also checks signed v1 limits during replay. Both tools compare a count supplied by the RPC. They cannot independently measure validator work, establish finality or predict how much compute a future signature scheme will use.

### Require an ML-DSA-44 sender

An ML-DSA-44 sponsor can pay fees for an Ed25519 sender. To require both signatures to use ML-DSA-44, keep the [six order settings](#match-a-direct-sol-order), stop the bridge and restart it with the sender requirement enabled. A fee ceiling is optional.

```sh
export QAVVI_READINESS_REQUIRE_ML_SENDER=true
node bin/qavvi.mjs mcp
```

Call `verify_transaction_readiness` with `{}`. Require `passesPolicy`, `solTransferMatched` and `requiresMlDsa44Sender` to be true and `solSenderScheme` to equal `ML-DSA-44`. Older bridges may ignore the setting. The archived Edgenet example passes. With a [signed mixed transfer](readiness.md#check-the-sol-sender-separately), the order can match and the fee check can pass while `passesPolicy` is false with `sender-not-ml`.

Only the operator can set this requirement. Use lowercase `true` or `false` in the environment, or a boolean `requireMlDsa44Sender` in the embedded readiness configuration. Enabling it requires all three order terms. With the setting unset or false, a matched order reports the sender scheme and `requiresMlDsa44Sender: false`. Both fields are absent without an order. The payer requirement stays enabled.

### Compare two reports of a SOL transfer

Two RPC reports can each balance while disagreeing about how much SOL the recipient started with. To catch this, pin both transaction results and the same order. The local bridge checks both files on every call. The agent supplies no arguments.

Run this example from the Agent Kit checkout in a fresh shell with no other readiness settings. It extracts the transaction results from [two saved mainnet observations](../examples/solana/public-payment/README.md#pin-both-records-before-comparing) at slot 485853042. Their full archives differ, but these two results have identical bytes and therefore the same digest.

```sh
set -eu
pair="$(mktemp -d)"
node --input-type=module - "$pair" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
for (const name of ['record.json', 'reference.json']) {
  const archive = JSON.parse(readFileSync(join('examples/solana/public-payment', name), 'utf8'));
  writeFileSync(join(process.argv[2], name), JSON.stringify(archive.transaction), { flag: 'wx' });
}
NODE
export QAVVI_READINESS_FILE="$pair/record.json"
export QAVVI_READINESS_SHA256=c3d15aff9ac70031b1eff1c16bd3fa0fee3ab28ee89f927b3a00ca49eac3c62f
export QAVVI_READINESS_SOL_REFERENCE_FILE="$pair/reference.json"
export QAVVI_READINESS_SOL_REFERENCE_SHA256=c3d15aff9ac70031b1eff1c16bd3fa0fee3ab28ee89f927b3a00ca49eac3c62f
export QAVVI_READINESS_FEE_PAYER=8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk
export QAVVI_READINESS_SENDER="$QAVVI_READINESS_FEE_PAYER"
export QAVVI_READINESS_RECIPIENT=BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ
export QAVVI_READINESS_LAMPORTS=47729801
node bin/qavvi.mjs mcp
```

Call `verify_transaction_readiness` with `{}`. Require `solReferenceMatched`, `solTransferMatched` and `balanceReplayVerified` to be true. Treat missing flags as a failed requirement. Check `passesPolicy` separately. Here both reports match, but the Ed25519 payer fails the ML-DSA-44 requirement with `payer-not-ml`.

- For your own transfer, use separate unwrapped base64 `getTransaction` results from the same cluster. Approve each file digest independently. The [file rules](#check-a-signed-transaction-offline) apply to both. An embedded server sets `solReferenceFile` and `solReferenceSha256` on `readiness`. Either setting requires both, two distinct JSON files and [all three order terms](#match-a-direct-sol-order).
- Both records must report success for the same direct SOL transfer. The bridge compares the full signed bytes, slot, fee and each account's starting and ending balances. If either reports `transactionIndex` or `meta.computeUnitsConsumed`, the other must report the same value. Use JSON integers. Zero counts and null means unreported. A mismatch returns a tool error.
- The [Solana Readiness Action](https://github.com/qavvi/solana-readiness-action/blob/368b877dbadf0ebbcc8c3ae6a41668a22c04ce81/README.md#compare-two-observations-of-a-sol-payment) can check the same fields in CI. These checks exclude logs, block contents and confirmation status. Use [public payment replay](#replay-a-saved-sol-payment) for full supported archives. Agreement cannot establish independent sources, execution or finality, or authorize signing or credit.

## Check an Edgenet migration offline

Use `verify_edgenet_migration` to answer one question. Did the address funded by the Ed25519 transfer sign and pay for the later ML-DSA-44 transfer in these records? This optional local Agent Kit tool calls the [migration pair inspector](migration.md#link-funding-to-a-later-payment). It checks two different transactions. [Readiness reference files](#compare-two-reports-of-a-sol-transfer) must still describe the same signed transaction. An Ed25519 payer still fails the ML-DSA-44 readiness policy.

### Replay the public pilot

Run these commands from this Agent Kit checkout. The [fixture script](../examples/solana/edgenet-migration-files.mjs) writes three JSON files to a new temporary directory and prints its path. It reconstructs test terms from a public Edgenet archive. It cannot prove the wallet's original intent.

```sh
dir="$(node examples/solana/edgenet-migration-files.mjs)"
export QAVVI_MIGRATION_APPROVAL_FILE="$dir/approval.json"
export QAVVI_MIGRATION_APPROVAL_SHA256=a340a3f59c4d2613383cbc2c2441c8726c924965296b753548e674cbc81802a3
export QAVVI_MIGRATION_FUNDING_FILE="$dir/funding.json"
export QAVVI_MIGRATION_PAYMENT_FILE="$dir/payment.json"
node bin/qavvi.mjs mcp
```

Call `verify_edgenet_migration` with `{}` through your MCP client. The pilot returns `fundedSenderMatched: true`, `order: "later-slot"` and `finalized: false`. No wallet or RPC is needed. Only this tool's checks are offline. Other bridge tools can make requests.

Leave all four settings unset to keep the tool hidden. Partial settings stop startup. Restart after changing pins. Embedded servers can pass `{ migration: { approvalFile, approvalSha256, fundingFile, paymentFile } }` as the second argument to `createServer`. Use absolute canonical paths to three distinct, regular, single-link `.json` files. Each call checks their exact bytes again.

### Supply an independent approval

Retain the original [migration plan](migration.md), funding signature, signed payment bytes and approved payment terms separately. Save each original base64 `getTransaction` result as UTF-8 JSON without its RPC envelope (32 KiB each). Independently review both files before recording their SHA-256 digests. Keep the approval file's own digest outside the evidence directory in trusted operator configuration. Never let an agent or a receipt supply the approval.

Use the [offline SDK exporter](migration.md#export-a-migration-for-review) to check both files and prepare the approval for review. Supply your own final slot limit. The exporter produces UTF-8 JSON up to 16 KiB with exactly these fields, lowercase hex digests and canonical padded base64 for binary data.

| Field | Value |
| --- | --- |
| `format` | `qavvi.edgenet-migration.v1` |
| `funding` | `sha256` of the funding file, Ed25519 `signature` in base58 and `plan` below |
| `funding.plan` | Copy `network` (`edgenet`), `genesisHash`, `source`, `destination`, `recentBlockhash`, `lamports`, `feeLamports`, `maxFeeLamports` and `slot` from the plan. Encode its `publicKey` and `message` in base64. |
| `native` | `sha256` of the payment file, `transactionId`, `sender`, `recipient`, `lamports` and the exact signed `wire` in base64 |
| `lastSlot` | Last acceptable reported payment slot, inclusive |

Use decimal strings for lamports and positive safe integer numbers for slots. Require `fundedSenderMatched`, `signaturesVerified`, `balanceReplayVerified`, `approvalDigestChecked`, `recordDigestsChecked` and `reportedSlotsInWindow` to be true. Funding must be at or after the planning slot. The payment must follow in a later slot (`later-slot`) or at a higher transaction index in the same slot (`later-index`). Missing same-slot positions return a tool error. Never substitute an individual readiness check for a failed pair.

The summary omits addresses, balances, amounts, signatures, hashes, positions and file paths. Reported balances can differ between transfers because other activity may intervene. Matching records cannot establish where the funds came from, execution on a particular cluster, chain finality or current key control. Never use this result to authorize a payment or credit.

## Replay a saved SOL payment

Give an agent the public transaction signature from your records. The local `replay_public_payment` tool checks the payer’s Ed25519 signature and compares the amount, fee, balance changes, reported status and block position in an [archived mainnet record](../examples/solana/public-payment/README.md#replay-the-record-offline). It works offline and accepts only the simple, single-signer v0 SOL transfers supported by the public record verifier.

The operator chooses the allowed signatures and file digests before starting the bridge. For the bundled public transfer, run this from the full Agent Kit checkout after installing dependencies.

```sh
inbox="$(mktemp -d)"
sig='4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF'
digest=ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c
cp examples/solana/public-payment/record.json "$inbox/$digest.json"
printf '[{"signature":"%s","recordSha256":"%s"}]\n' "$sig" "$digest" > "$inbox/pins.json"
QAVVI_PUBLIC_PAYMENT_INBOX="$inbox" node bin/qavvi.mjs mcp
```

Call `replay_public_payment` with this input.

```json
{"signature":"4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF"}
```

Expect `lamports` of `"47729801"`, a `feeLamports` of `5000` and index `7` in slot `485853042`. The payer signed the transfer. The archived RPC reported the slot and finalized status. A matching digest establishes file identity only. The result cannot establish independent consensus, a hardware audit or a review before signing. Never use it to authorize signing, release funds or credit an order.

For your own records, obtain the expected signature and lowercase SHA-256 digest separately from the evidence. Protect the directory and its parents from writes by agents and providers. Supply only public records. Anyone with tool access and a matching signature can see the amount, fee, slot and file and message hashes. The reply omits account addresses, balances, raw transactions and other signatures.

- Set `QAVVI_PUBLIC_PAYMENT_INBOX` to an absolute directory to enable this tool. Leave it unset to keep the tool disabled.
- Store a nonempty array of entries with `signature` and `recordSha256` in `pins.json` (64 KiB maximum). Invalid or duplicate signatures prevent startup. Restart the bridge to change or revoke pins.
- Keep each original record in a regular file named `<recordSha256>.json` (5 MiB maximum). The bridge rereads the file on every request. An unknown signature, changed bytes including whitespace, or inconsistent evidence returns an error. The agent cannot choose a path, supply an RPC endpoint or replace a pin through this tool.

### Require agreement with a second record

Add `referenceSha256` to a payment entry to require [two exact files](../examples/solana/public-payment/README.md#pin-both-records-before-comparing). The agent still supplies only the signature. The bridge checks both file digests and both observations on every call. Missing files, changed bytes or conflicting balances, slots or block positions return a tool error. There is no fallback to a single record.

To try it, stop the earlier bridge and run this from the same checkout with the example `sig` and `digest`. This uses a fresh directory so it leaves the original setup intact.

```sh
paired="$(mktemp -d)"
ref=92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b
cp examples/solana/public-payment/record.json "$paired/$digest.json"
cp examples/solana/public-payment/reference.json "$paired/$ref.json"
printf '[{"signature":"%s","recordSha256":"%s","referenceSha256":"%s"}]\n' "$sig" "$digest" "$ref" > "$paired/pins.json"
QAVVI_PUBLIC_PAYMENT_INBOX="$paired" node bin/qavvi.mjs mcp
```

Call `replay_public_payment` again. Require `digestChecked`, `referenceChecked` and `referenceDigestChecked` to be true for this policy. The example reports the same transfer slot, 485853042, at two different RPC read heights (`statusContextSlot` 486907661 and `referenceStatusContextSlot` 486908952). Single-record entries omit the reference fields.

If `referenceIdenticalBytes` is true, the records are byte-for-byte copies. Different bytes can also come from one source. The tool always reports `independentSourcesVerified: false` for a pair. Agreement cannot substitute for a hardware audit, prove consensus or authorize credit.

### Check the payment against your order

An operator can require [an exact SOL transfer](../examples/solana/public-payment/README.md#match-a-transfer-to-an-order) in `replay_public_payment` and `verify_public_payment_audit`. Add `expectedSolTransfer` to the appropriate entry in each tool's own `pins.json`. Use the sender, recipient and transfer amount from the approved order. Keep this file local and restart the bridge after changing it.

For example, this payment inbox checks the two files from the preceding example against a test order.

```json
[
  {
    "signature": "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF",
    "recordSha256": "ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c",
    "referenceSha256": "92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b",
    "expectedSolTransfer": {
      "sender": "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
      "recipient": "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
      "lamports": "47729801"
    }
  }
]
```

Use distinct Ed25519 wallet addresses. Enter the amount in lamports as a positive decimal string, without leading zeros or the network fee. A partial order stops startup. A valid order for a different transfer fails the call.

The agent supplies only the signature. Require `solTransferMatched: true` when an order is mandatory. The response omits the wallet addresses and still shows the public amount and fee. Without a configured order the marker is absent. A match cannot replace missing audit evidence, establish invoice uniqueness or authorize credit.

### Check an invoice slot window

A customer can send the same amount to the same address twice. To reject a transfer outside the invoice period, add `paymentSlotWindow` alongside `expectedSolTransfer` in the local `pins.json` entry. This works with both `replay_public_payment` and `verify_public_payment_audit`. Configure each inbox separately and restart the bridge.

For the archived example above, add this field to the order entry.

```json
{
  "paymentSlotWindow": { "firstSlot": 485853042, "lastSlot": 485853142 }
}
```

Both bounds are inclusive. Use positive, safe integer slot numbers from the invoice terms. For a single slot, set both bounds to the same value. A missing order, a missing bound or a reversed range stops startup. The agent still supplies only the transaction signature.

The example records place the transfer at slot `485853042`. Change `firstSlot` to `485853043` and restart the bridge. Replay now fails because the reported transfer predates the invoice. Later RPC read heights and the hardware audit timestamp cannot extend the window. Paired records must still agree.

To reproduce this decision outside the bridge, [check the same invoice in the SDK or CLI](../examples/solana/public-payment/README.md#check-an-invoice-slot-window). Both use the same slot bounds as the local bridge.

Require both `solTransferMatched: true` and `reportedSlotInWindow: true` when the window matters. The second field is absent without a window. This checks archived RPC observations. It cannot prove consensus or identify which invoice a customer meant to pay. Track used signatures separately and never issue credit from this result alone.

## Verify a hardware audit offline

Use `verify_public_payment_audit` to check a pinned Intel TDX worker’s audit of a public SOL transfer that Solana RPC reported as finalized. The tool checks the wallet’s Ed25519 signature, the worker’s ML-DSA-65 signature, the reported block position and the hardware evidence. It uses the bridge’s clock and cached Intel verification data. It never calls an RPC or fetches fresh evidence.

The operator enables this tool separately from [record replay](#replay-a-saved-sol-payment). For the public example, first obtain [the payment bundle](../examples/solana/public-payment/README.md#verify-the-hardware-audit-offline). In the full Agent Kit checkout, place it at `payment.json` and set `BUNDLE_SHA256` to the 64 lowercase hex digits saved separately when you approved that bundle. Never take the expected hash from the file being checked.

```sh
(
  set -eu
  test "${#BUNDLE_SHA256}" -eq 64
  printf '%s' "$BUNDLE_SHA256" | grep -Eq '^[0-9a-f]{64}$'
  inbox="$(mktemp -d)"
  sig='4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF'
  ref=92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b
  cp payment.json "$inbox/$BUNDLE_SHA256.json"
  cp examples/solana/public-payment/reference.json "$inbox/$ref.json"
  printf '[{"signature":"%s","bundleSha256":"%s","referenceSha256":"%s"}]\n' "$sig" "$BUNDLE_SHA256" "$ref" > "$inbox/pins.json"
  QAVVI_PUBLIC_AUDIT_INBOX="$inbox" node bin/qavvi.mjs mcp
)
```

Call `verify_public_payment_audit` with the public signature alone.

```json
{"signature":"4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF"}
```

For this example, expect `scope` of `archived-post-settlement-audit` and `hardwareVerified` true. The second record agrees about the transfer (`referenceChecked`) and matches the operator's [reference digest](../examples/solana/public-payment/README.md#pin-the-exact-reference-file) (`referenceDigestChecked`). Its RPC context slot differs, so `referenceIdenticalBytes` is false. The tool cannot establish that the two sources are independent. The audit time (`issuedAt`, Unix milliseconds) is separate from transaction time. Finality remains RPC-reported. The result cannot establish pre-signing review or authorize signing, payment or credit.

For other payments, use an absolute directory controlled by the operator. Protect it and its parents from agent and provider writes. Include only public evidence. Any caller with a matching signature can see the amount, fee, slot, audit time and evidence hashes.

- At startup the bridge reads `pins.json` once (64 KiB maximum). Use one entry per signature. Restart to change pins. Unset `QAVVI_PUBLIC_AUDIT_INBOX` to disable this tool.
- Each request checks the original bytes of the bundle (8 MiB maximum) and any pinned reference (5 MiB maximum). Name each regular file after its lowercase SHA-256 followed by `.json`. Omit `referenceSha256` to check only the bundle. If present, the reference must match both its digest and the transfer.
- Missing, altered or expired evidence fails the audit. A successful record replay cannot replace it. The offline verifier cannot learn about later revocations. To refresh expired Intel data, the operator must prepare a new bundle, approve its digest and restart the bridge.

## Read a mainnet price

The local `quote_mainnet_swap` tool reads [one Raydium WSOL/USDC pool](https://explorer.solana.com/address/47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4) with limited liquidity. It does not compare routes. The estimate cannot authorize a swap, reserve liquidity or execute a transaction.

For a 0.0005 WSOL estimate with 0.5% slippage, ask the user before allowing the public RPC read and keep MCP tool approval enabled.

```json
{
  "amountIn": "500000",
  "slippageBps": 50,
  "allowPublicRpc": true
}
```

- Supply 1 to 1,000,000 WSOL lamports as a decimal string, up to 0.001 WSOL. Slippage accepts 0 to 500 whole basis points. Very small inputs can round to zero output and return an error.
- Your MCP client sees the inputs and result. The tool checks the mainnet genesis hash and reads seven public accounts at one confirmed slot. The RPC at `api.mainnet-beta.solana.com` sees your IP, timing and the public accounts. The tool computes amounts and slippage locally. It accepts no wallet, credentials, pool selection or custom endpoint.
- `expectedAmountOut` and `minimumAmountOut` include the 0.30% pool fee. The minimum rounds up to a whole USDC base unit. `priceImpactBps` measures the effect of the trade on the pool price before token rounding, excluding fees. Rent and network fees are separate. Liquidity can change before the 50-second estimate expires.

## Preview a test swap

The local Agent Kit tool `quote_devnet_swap` estimates how much one test token would return for another in the [Raydium WSOL/USDC devnet pool](https://explorer.solana.com/address/GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi?cluster=devnet). Keep tool approval enabled in your MCP client. Ask the user before allowing a public RPC read. The flag records the caller’s decision and cannot prove human consent.

For example, estimate a swap of 0.0005 test WSOL with up to 0.5% slippage.

```json
{
  "direction": "WSOL-USDC",
  "amountIn": "500000",
  "slippageBps": 50,
  "allowPublicRpc": true
}
```

- Use `WSOL-USDC` or `USDC-WSOL`. Enter the exact number of input base units as a decimal string up to one test token. One WSOL contains 1,000,000,000 units and one USDC contains 1,000,000. Slippage accepts whole basis points from 0 to 500.
- The tool checks the devnet genesis hash, then reads seven public pool, mint, oracle and vault accounts at one confirmed slot. The RPC at `api.devnet.solana.com` sees your IP, timing and public account list. Your MCP client can see the inputs and results. The kit computes amounts locally. Do not supply a wallet address, transaction or credentials.
- The result includes raw and decimal input, estimated output, minimum output and trading fee. The 0.25% pool fee rounds up in input units. Network fees and account rent are excluded. The effective price is output per input token after pool fees. Its fraction is exact. The display truncates at 12 decimal places when needed.
- `expiresAt` marks a 50-second local preview window. Liquidity can change immediately and devnet prices do not represent market prices. The tool neither reserves liquidity nor constructs, signs or broadcasts a transaction.

A preview cannot authorize a swap. Use [Moss](https://qavvi.xyz/chat#swap) to request a fresh quote, verify a Capsule, approve in a wallet and check settlement separately. A submitted transaction is public on devnet.
