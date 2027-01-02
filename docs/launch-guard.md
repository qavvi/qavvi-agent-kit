# Launch Guard

A buyer can require a creator's token lock to hold for the next hour. In this prototype, the Solana program checks that condition in the same transaction as the SOL payment and token delivery. If the condition fails, the trade rolls back. Solana can still charge a transaction fee.

**Local Solana VM only.** This is a bilateral trade between two signers. It is unaudited and has no deployment, exchange integration or production custody. Never fund the fixture addresses.

## Reproduce it

Use Node.js 24.22.1, Rust and cargo-build-sbf 4.6.0 from a checkout of this repository. The build may download public toolchains and crates. The rehearsals use no RPC, wallet or funds.

```sh
npm ci --ignore-scripts
node cli/launch-guard.mjs --demo
npm run test:launch-guard
```

The first command after installation measures actual signed packets. The second builds the [Solana program](../programs/launch-guard/src/lib.rs), runs host tests, loads the compiled program in Mollusk and checks the SDK output independently in Rust. Capsules 0.38.0 includes `@qavvi/capsules/launch-guard` and the packet demo. Run `npx --no-install qavvi-launch-guard --demo` after installing the SDK. The Rust tests require the repository checkout.

## Replay a guarded purchase

This [recording](../examples/solana/launch-guard) comes from the compiled program in a local VM. After installing dependencies, run this from the repository root. Replaying the files needs only Node.

```sh
id=2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083
dir=examples/solana/launch-guard
node cli/launch-guard.mjs verify "$dir/$id.order.json" "$dir/$id.result.json" "$id"
```

The buyer paid 20,000,000 simulated lamports and received 1,000,000 raw token units. The vault held 50,000,000 units before and after the purchase. The fee is zero because the VM ran the decoded instructions with simulated signer privileges. Rust and JavaScript independently checked the signatures on the v2 packet.

The two signatures cover the transaction. They do **not** authenticate the balance report. A matching report can be fabricated. The checker leaves `executionVerified`, `finalityVerified` and `custodyVerified` false. Never use this result alone to credit a payment, unlock funds or retry a trade.

To save a fresh SPL order, result and snapshot, run `npm run test:launch-guard -- "$PWD/guard-replay"` with a directory that does not already exist. The test runner prints the local program and snapshot digests. A different build may produce different digests.

### What the VM exporter checks

The [exporter](../scripts/check-guard-reports.mjs) checks all four original Mollusk captures before creating the export directory. Each token program has a successful purchase and a failed attempt with one raw unit less in the vault. The failed attempt must use the same signed packet and bank slot, return the expected error and preserve every balance. Both attempts must stay within the signed compute budget. The suite also rejects a copy of the failed trade with its error cleared.

Each capture must be a regular UTF-8 JSON file of at most 256 KiB. Duplicate fields, lossy number encodings and malformed bytes stop the entire export. The pins cover the emitted order, result, snapshot and program bytes. They do not authenticate the original VM run or establish on-chain settlement.

## Check the lock at the sale slot

A vault can hold 50 tokens while a withdrawal of five is due in the next hour. A balance report alone cannot tell a buyer how many tokens the lock protects through that hour. The optional snapshot check reads pending withdrawals, recomputes the amount locked through the buyer's deadline and rejects a changed approval nonce.

Try the recorded SPL purchase from the repository root. These three example pins refer only to this synthetic VM run.

```sh
id=2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083
capture=454574b4e0ac310e9a8b31e2652526e756e3cd52b2af3c8b0ec73d053bb3b432
program=df4b17fec084fa2e8d21bb49bcd753bbdb2ab00bdcc7805e452f57c53a8b3b5b
base=examples/solana/launch-guard/$id
node cli/launch-guard.mjs verify-snapshot "$base.order.json" "$base.result.json" "$id" \
  "$base.snapshot.json" "$capture" "$program"
```

At simulated slot 1000, the capture shows no pending withdrawal and 50,000,000 raw units locked through Unix time 1800003600. The [VM test](../programs/vault-tests/tests/typed_guard.rs) hashes the exact program bytes it loads and checks that the guard, mint and vault remain unchanged. Using the same signed order and success report with the failed run's snapshot falls one raw unit short and is rejected for both SPL and Token-2022.

This example uses Capsules 0.38.0. The 0.35.0 snapshot report omits `reportedBlockTimeStatus`. If you validate the exact set of fields in your integration, allow this extra field when upgrading.

```js
import { verifyGuardedOrderSnapshot } from "@qavvi/capsules/launch-guard";

const checked = verifyGuardedOrderSnapshot({
  orderJson, orderSha256, record, snapshotJson, snapshotSha256, programSha256,
});
console.log(checked.slot, checked.locked, checked.horizonEnd, checked.reportedBlockTimeStatus);
```

Keep the order digest at approval time. Select the allowed program digest from an independent build record. Obtain the snapshot digest from a trusted observer of the bank immediately before this purchase. Computing all three pins from files supplied by the same reporter would let that reporter choose the evidence.

- Use compact UTF-8 JSON without a trailing newline for `snapshotJson`, at most 65,536 bytes. Its fields are `format` (`qavvi.launch-guard.snapshot.v1`), `wireSha256`, `program`, `programSha256`, `slot`, `now`, `guard`, `mint` and `vault`. Use lowercase hexadecimal SHA-256 digests, the signed packet's exact bytes, a numeric slot and a bank timestamp in Unix seconds.
- Each account carries `address`, `owner`, `executable`, `lamports` as a decimal string and `data` as canonical base64. The checker validates the account addresses and owners, program ID, policy, mint precision, token supply, vault balance and lamports. It requires the report's exact slot and a matching `blockTime` when supplied and non-null.
- The command exits with 1 on mismatch. It never falls back to the balance check. The `verify` command and `verify_guarded_purchase` tool check signatures and reported balances only.

**Where the time came from.** The lock calculation uses the pinned snapshot's `now`. Since 0.36.0 the SDK, CLI and MCP snapshot reports also include `reportedBlockTimeStatus`. A value of `matched` means the report supplied the same Unix second. A value of `unavailable` means the report omitted `blockTime` or set it to `null`. The archived VM example returns `unavailable`. If your policy requires a second time value, require `matched` explicitly. Agreement alone cannot establish that the two files came from independent sources.

**Trust boundary.** `snapshotMatched` means these inputs agree. A file digest cannot authenticate a bank or prove the selected program ran. The checker leaves `programExecutionVerified`, `executionVerified`, `finalityVerified` and `custodyVerified` false. The result cannot authorize payment credit or release.

## Pin the exact balance report

The signed order fixes the terms of a purchase. You can also check that a later replay uses the exact report you previously accepted. Save its SHA-256 separately at that time, including any final newline in the bytes you hash. Recomputing the expected digest from the file under review would allow a replacement to pass.

Both commands below use the synthetic VM recording. Run them from the Agent Kit root to use the included files. In your own project, install `@qavvi/capsules@0.38.0` and use `npx --no-install qavvi-launch-guard` with your own files. The `--result-sha256` flag takes 64 lowercase hexadecimal characters and follows all required arguments.

```sh
id=2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083
report=e9a5dc7fc7f4ac3da37c9689f00538d98f2ccb147c2e9fe80bcea01e8c7e7e3a
capture=454574b4e0ac310e9a8b31e2652526e756e3cd52b2af3c8b0ec73d053bb3b432
program=df4b17fec084fa2e8d21bb49bcd753bbdb2ab00bdcc7805e452f57c53a8b3b5b
base=examples/solana/launch-guard/$id
node cli/launch-guard.mjs verify "$base.order.json" "$base.result.json" "$id" \
  --result-sha256 "$report"
node cli/launch-guard.mjs verify-snapshot "$base.order.json" "$base.result.json" "$id" \
  "$base.snapshot.json" "$capture" "$program" --result-sha256 "$report"
```

On success, both commands print `resultSha256`. Only a successful pinned check adds `resultDigestChecked: true`. A mismatch exits with status 1 and no JSON output. All signature, balance and applicable lock checks still run on matching bytes.

A matching digest cannot prove that the reporter told the truth, that the program ran or that the trade settled. For example, the balance check accepts slots within the approved window. The snapshot check also requires the exact slot of the capture.

### Compare a reported transaction position

In this checkout the SDK, CLI and both Launch Guard MCP tools preserve a known top-level `transactionIndex` alongside `slot`. This change is pending release. The index must be a nonnegative safe JSON integer. Zero is the first position. A missing or null index leaves the field out of the summary. The original result digest still distinguishes those two files.

If your review requires a specific position, keep the expected slot and index separately. After [checking the pinned bytes](#check-a-report-in-a-browser), reject missing or different positions before comparing other observations.

```js
function matchesPosition(report, expectedSlot, expectedIndex) {
  return Object.hasOwn(report, "resultDigestChecked") &&
    report.resultDigestChecked === true &&
    report.slot === expectedSlot &&
    Object.hasOwn(report, "transactionIndex") &&
    Object.is(report.transactionIndex, expectedIndex);
}
```

The bank snapshot includes a slot. It supplies no independent transaction index. Matching a reporter's position cannot establish inclusion or finality. The local VM runs instructions in isolation and produces no transaction index.

### Require a matching block time

If your workflow needs a second timestamp for the lock deadline, use `verify-snapshot` with `--require-block-time` after the result pin. Keep the variables from [the pinned example](#pin-the-exact-balance-report).

```sh
node cli/launch-guard.mjs verify-snapshot "$base.order.json" "$base.result.json" "$id" \
  "$base.snapshot.json" "$capture" "$program" --result-sha256 "$report" --require-block-time
```

**Expect exit 1 and no JSON for this VM recording.** Its report omits `blockTime`. The default check above accepts a missing or null time. Both modes reject a conflicting time. Never fill in missing evidence from the snapshot.

In Capsules 0.38.0, add `requireBlockTime: true` and the independently saved `resultSha256` to [the byte reader](#check-a-report-in-a-browser). Only `verifyGuardedOrderSnapshotBytes` supports this option. The report must supply the same Unix second as the pinned snapshot’s `now`, as an integer or its decimal string. Omit the option to retain the default check.

Require `blockTimeRequired: true`, `resultDigestChecked: true` and `reportedBlockTimeStatus: "matched"` for a strict pass. Balance checks alone cannot meet this requirement. Agreement between the two files cannot establish an independent clock, execution or current custody.

## Check a report in a browser

Capsules 0.38.0 exports both byte readers from `@qavvi/capsules/launch-guard`. Read the original UTF-8 result object without a JSON-RPC wrapper. Parsing and reserializing it first can hide duplicate fields or round a slot number. Both readers accept a non-shared `Uint8Array` of 1 to 131072 bytes. They check the digest and parse the same copy. They reject ambiguous JSON, invalid UTF-8, a byte order mark and nesting deeper than 32 levels. Use `JSON.stringify` spellings for strings and numbers. Pretty printing is fine, but changes the digest.

For a saved capture, supply the original order, capture and program pins from your own records. This example also requires a previously saved result digest.

```js
import { verifyGuardedOrderSnapshotBytes } from "@qavvi/capsules/launch-guard";

export async function checkReport(file, order, capture, resultSha256) {
  if (file.size < 1 || file.size > 131072) throw new Error("Unexpected report size.");
  const resultBytes = new Uint8Array(await file.arrayBuffer());
  return verifyGuardedOrderSnapshotBytes({
    orderJson: order.orderJson,
    orderSha256: order.orderSha256,
    snapshotJson: capture.snapshotJson,
    snapshotSha256: capture.snapshotSha256,
    programSha256: capture.programSha256,
    resultBytes,
    resultSha256,
  });
}
```

For a balance check alone, call `verifyGuardedOrderReportBytes({ orderJson, orderSha256, resultBytes, resultSha256 })`. If you have no prior result digest, omit the `resultSha256` property entirely. Both readers return the computed digest. Only a successful comparison with a supplied pin sets `resultDigestChecked`. The existing `record` APIs still work for parsed data, but cannot establish the identity of the original file. Neither type of check proves on-chain execution or finality.

## Save an order before collecting a report

An application can pin the signed packet and its own fee ceiling after checking the user's terms. Save the exact returned JSON and keep the digest in the application's own order records. The digest covers the file bytes, including any whitespace. Never accept the expected digest from the same untrusted source as the result.

```js
import {
  prepareGuardedOrder, verifyGuardedOrderReport,
} from "qavvi-agent-kit/solana/launch-guard";

// policy, condition and terms come from the reviewed order.
const order = prepareGuardedOrder({
  policy, condition, terms, wire, publicKeys, maxFeeLamports: "10000",
});
// After obtaining a separate balance report, reload the trusted order.
const report = verifyGuardedOrderReport({ ...order, record });
console.log(report.buyerDebitLamports, report.amount, report.vaultBalance);
```

For legacy transactions omit `publicKeys`. For v2 supply the buyer and seller ML-DSA-44 public keys. The fee limit is a local accounting policy. A limit of `"0"` selects fee-free rehearsal only. If your app already has the exact signed packet, use `verifyGuardedSaleSettlement` with the same inputs plus `record` for a direct check.

The record follows the [Solana getTransaction result](https://solana.com/docs/rpc/http/gettransaction) with base64 transaction encoding. Supply the result object without the JSON-RPC envelope. Include version `"legacy"` or `2`, the slot, fee, error status, the complete lamport and token balances and an empty `innerInstructions` array. This narrow profile uses only static accounts. It rejects additional transfers, account substitutions, duplicate token rows, a changed vault balance, an out-of-window slot or a buyer fee above the ceiling. Save token quantities as raw decimal strings. Preserve large integer balances as decimal strings before parsing them into JavaScript numbers.

The CLI accepts an exact order of up to 16 KiB and a report of up to 128 KiB. It expects JSON.stringify formatting for strings and numbers, with optional indentation in the report. For instance, use `1` in place of `1.0` for a rounded display amount, or omit that optional display field. The checker compares raw quantities. Duplicate keys and ambiguous numeric encodings fail.

### Match a fee quote exactly

A ceiling of 11,000 lamports allows a reported fee of 9,999 even when the buyer expected 10,000. If the buyer approved a specific fee, save that value from an independent quote before you receive the balance report. For example, a 20,000,000 lamport purchase with a 10,000 lamport fee must debit exactly 20,010,000 lamports.

```js
const approval = {
  policy, condition, terms, wire, publicKeys,
  maxFeeLamports: "11000",
  expectedFeeLamports: "10000",
};
const quotedOrder = prepareGuardedOrder(approval);
// Store the digest separately. Later, supply the saved order and the report.
const receipt = verifyGuardedOrderReport({ ...quotedOrder, record });
if (receipt.exactFeeMatched !== true) throw Error("Missing fee check");
```

Use a positive decimal string without leading zeros, at most the ceiling. A different reported fee fails even if the buyer balance changes by the same amount. For a direct check, call `verifyGuardedSaleSettlement({ ...approval, record })`. Omit the quote for fee-free VM rehearsals.

Capsules 0.38.0 writes `qavvi.launch-guard.order.v2` for exact fees. The format works with both legacy and v2 transactions. Older readers reject it. Omitting the quote preserves the original v1 order bytes and digest. Keep each saved order intact. Passing a fee override to `verifyGuardedOrderReport` fails.

Both CLI commands and both guarded purchase MCP tools apply the saved policy. Require `exactFeeMatched` to be true when a quote is mandatory. Ceiling-only reports omit it. The match checks the reported debit against your local quote. It cannot authenticate a quote, enforce fees on chain or prove settlement.

## Let an agent check a purchase

Set `QAVVI_GUARD_INBOX` to an absolute, operator-controlled directory in the local Agent Kit MCP server environment. Restart the bridge. Leave the setting unset to keep the tool disabled. For the public rehearsal, use the absolute path to `examples/solana/launch-guard`.

Store the order and unwrapped result as `<orderSha256>.order.json` and `<orderSha256>.result.json` in that directory. Keep the agent's access read-only. Pass only the digest from your own order record to `verify_guarded_purchase`.

```json
{"orderSha256":"2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083"}
```

The agent gets the two file digests, version, slot, quantities, fee and verification scope. The tool excludes account addresses, signed bytes and provider logs from its response. It cannot list the directory, select a path, send a transaction or call a provider. Anyone with access to the tool and a valid order digest can see the amounts. Use a separate directory for each access group.

## Check a pinned lock with an agent

To check how much stays locked through the buyer’s deadline, use `verify_guarded_purchase_snapshot`. It takes the same `orderSha256` as above. The operator chooses the evidence before the bridge starts. The agent cannot supply files, change the expected hashes or approve a purchase.

The MCP server requires the full Agent Kit. From that checkout, try the archived local VM recording with the following command. This tool is disabled by default and independent of `QAVVI_GUARD_INBOX`. Leave that setting unset if your agent should only see the snapshot tool for Launch Guard.

```sh
QAVVI_GUARD_SNAPSHOT_INBOX="$PWD/examples/solana/launch-guard" node bin/qavvi.mjs mcp
```

The result matches [the CLI snapshot check with the report pinned](#pin-the-exact-balance-report). The snapshot tool always requires the operator's result digest and returns `resultDigestChecked: true` on success. The standard balance inbox checks no result pin. The separate pinned balance inbox checks the result digest but cannot check a lock. For this recording, `snapshotMatched` is true, `locked` is `"50000000"` raw units, `pendingAmount` is `"0"` and `horizonEnd` is `1800003600`. These are simulated values. The report stays scoped to `reported-balances`. It cannot establish program execution, settlement, finality, custody or the current lock.

For your own replay, use an absolute, operator-controlled directory. Keep it and its parent directories protected from writes by the agent and evidence providers. Store `<orderSha256>.order.json`, `<orderSha256>.result.json` and `<orderSha256>.snapshot.json` as regular files beside [pins.json](../examples/solana/launch-guard/pins.json). The manifest is a nonempty JSON array with one entry per approved order and exactly four lowercase SHA-256 digests per entry.

| Field | Source |
| --- | --- |
| `orderSha256` | Your order digest saved at approval |
| `resultSha256` | The exact report bytes you accepted for replay, including formatting |
| `snapshotSha256` | A trusted observer’s capture of the bank before the purchase |
| `programSha256` | Your independent record of the allowed program build |

The extra result pin prevents a different report from silently replacing the approved copy. It does not authenticate the provider. Never let a reporter choose the pins. For a fresh **local VM** rehearsal, the [test runner](../scripts/check-guard-reports.mjs) writes the SPL files and their own manifest to the new export directory supplied to `npm run test:launch-guard`.

The bridge reads the manifest once at startup. Missing, ambiguous, oversized (over 64 KiB) or repeated entries stop startup. Restart to change or revoke pins. Each call rereads the three evidence files. An unknown order, changed file or failed lock check returns an error without exposing file paths or provider logs. Never substitute a balance-only result for a failed lock check or use either tool to release funds.

## What a buyer can require

The [VM tests](../programs/vault-tests/tests/launch_guard.rs) use a synthetic lock of 50 tokens, with six decimals. The buyer offers 0.02 SOL for one token from a separate seller.

1. With 50 tokens locked and no pending withdrawal, both assets move.
2. A creator requests a withdrawal of five tokens. Replaying the buyer's previous order now fails because the approval nonce changed. A new order that forbids pending withdrawals fails too.
3. A buyer who permits a pending release must still get the minimum locked amount through their entire time window. Just before the release boundary, 50 count. At the boundary, only 45 count.
4. The VM also places transfers before a failing assertion and checks every balance reverts. The SDK permits only the intended three instructions, in order.

The check only covers tokens held by that vault. It cannot identify the source of deposits or prevent sales from other wallets. It offers no assurance about token price, liquidity or the creator's identity.

## Withdrawal controls

The vault address commits to the creator, mint, SHA-256 digest of the ML-DSA-44 public key, earliest release, notice period and withdrawal cap. The token account belongs to the program-derived guard address. Anyone can deposit into the correct token account. Only the release path can move tokens out under these program rules.

- The SDK expects a creator wallet. The program requires the creator's signer privilege and a valid ML-DSA-44 signature on the exact withdrawal request. Keep the two authorizations independent. The program cannot determine who controls either key.
- The signed digest binds the program, guard, policy, current nonce, amount and last valid slot. The maximum remaining validity is 150 slots. The program verifies the signature, consumes the nonce and allows only one pending withdrawal.
- Every withdrawal must respect at least 24 hours of notice, the original unlock time, the per-release cap and a minimum of 24 hours between executions. The buyer's horizon must be strictly shorter than the notice period. A new approval therefore cannot mature during that window.
- Anyone can execute a mature withdrawal. The destination must be the creator's associated token account. A failed token transfer reverts the state change. A missing or ineligible destination can delay release.
- There is no emergency exit, cancellation, key recovery or rent reclaim. A lost signing key can strand assets. A production design needs a reviewed recovery policy, cluster-specific signing domain, audited deployment and explicit upgrade-authority rules.

## Integrating the prototype

Inputs use base58 addresses, timestamps in Unix seconds, slots as safe integers and raw token quantities and nonces as unsigned decimal strings. The client verifies trusted terms supplied separately from the transaction. Require independent evidence of the intended creator, mint, policy and program before presenting any protection claim.

```js
import {
  inspectLaunchGuard, buildGuardedSale, verifyGuardedSale,
} from "@qavvi/capsules/launch-guard";

const condition = {
  minLocked: "50000000", horizonSeconds: 3600, requireNoPending: true,
  expectedNonce: "0", slot: snapshot.slot, validUntilSlot: snapshot.slot + 100,
};
const preflight = inspectLaunchGuard(policy, condition, snapshot);
const unsigned = buildGuardedSale(policy, condition, terms);
// Both wallets review the same message. Supply their signed bytes separately.
verifyGuardedSale(policy, condition, terms, signedWire);
```

A snapshot contains the guard, mint, vault, slot and clock from one trusted bank. Preflight can go stale. The program rechecks custody during execution. The exact sale uses instruction 7, a System Program SOL transfer and SPL TransferChecked. Both traders must sign, with distinct, canonical token accounts that still have the right owners. The SDK rejects extra instructions, modified amounts, swapped signatures and altered guard conditions. Instruction 6 is the standalone lock assertion. It checks no external route or trader accounts.

Initialization takes five instructions, including two public key writes and two growth steps. Execute each separately. The final account occupies 24,440 bytes. Only create and fund the vault ATA after final preparation and independent confirmation of key possession. Withdrawal approval uses four signature writes and a queue instruction. Use `launchGuardComputeBudget("prepare")` before the final growth step and `launchGuardComputeBudget("queue")` before queueing. The rehearsal uses 1,350,000 and 450,000 CU respectively. The SDK provides no broadcast or automatic retry.

## What was measured

| Signed packet | Bytes | Remaining |
| --- | ---: | ---: |
| Largest setup or approval packet, separate payer | 1,103 | 129 of 1,232 |
| Ed25519 buyer and seller | 565 | 667 of 1,232 |
| v2 ML-DSA-44 buyer and seller | 7,920 | 272 of 8,192 |

The v2 rehearsal creates two typed signer addresses, builds the corresponding token accounts and signs the same 452-byte message twice with independent ML-DSA-44 keys. Each signature uses its own raw address as context. [Rust independently verifies the signed wire](../programs/vault-tests/tests/typed_guard.rs). In a separate synthetic bank the VM ran the three decoded instructions. A shortfall of one raw unit stopped the purchase without changing balances. At the exact floor, 20,000,000 lamports and 1,000,000 raw token units changed hands. The v2 packet is an offline compatibility test. The local VM accepts supplied signer privileges and does not execute a native v2 validator transaction.

[Experimental Solana Kit](../tests/interop/solana-kit/protocol.test.mjs) reproduced both signed v2 packets byte for byte and derived the same typed signer addresses.

[Agent Kit CI](../.github/workflows/solana-readiness.yml) verifies two signed packets with the [Readiness Action](https://github.com/qavvi/solana-readiness-action/commit/bbeb5fa706b5744b8d2ae54b7124f8a27029e977). The [earlier Edgenet exchange](edgenet-swap.md) used 7,778 bytes. The local guarded purchase used 7,920. CI permits up to 142 bytes of growth and requires 272 bytes free. This comparison measures size across two different transactions. Only the earlier exchange ran on Edgenet.

The compiled program exercised both classic SPL Token and a narrow Token-2022 profile. The latter used [archived $QAVVI mint bytes](../tests/fixtures/authorities/qavvi.json) at slot 484765545 with simulated token balances, owners and orders. Peak measured purchase costs across the standard timing cases were 10,238 CU for classic SPL and 16,345 CU for the archived mint. A synthetic 4,096-byte metadata case used 87,405 CU. These are local instruction measurements. They exclude native signature processing, network fees and production account contention.

Mints require positive supply, at most 18 decimals, and no mint or freeze authority. Token-2022 allows a plain mint or an immutable self-referencing metadata pointer with immutable metadata. Token accounts must have only the immutable-owner extension for Token-2022. The program rejects unsupported extensions, native accounts, frozen balances, delegates and close authorities. Support for this mint says nothing about other launches until their own account data passes the checks.
