# Verify a completed mainnet payment

[Open the transaction on Solana Explorer](https://explorer.solana.com/tx/4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF) or [check the public audit in Wallet Explorer](https://wallet.qavvi.xyz/#payment/4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF).

A wallet sent **0.047729801 SOL** in a public transfer selected from a finalized Solana block. The RPC reported a 5,000 lamport fee. Qavvi audited the transfer afterwards. Neither party needs an account with Qavvi.

| Observation | Value |
| --- | --- |
| RPC block time | 2026-12-25 15:49:36 UTC |
| Hardware receipt time | 2026-12-25 15:51:34.713 UTC |
| [Block](https://explorer.solana.com/block/485853042) and zero-based transaction index | 485853042, index 7 |
| Message SHA-256 | `92d1671991b28d941a640878d7baa0d6ca1e8d8f79ae17946aa3019b7c5134bf` |
| [Public audit](audit.json) SHA-256 | `441c634e1ab332d2156638a23b6abe9997796fcf07f8ac4b0b95d8d53916f010` |

## Replay the record offline

Install Capsules once in a clean directory with Node.js 24.22.1 on macOS or Linux.

```sh
npm install --ignore-scripts @qavvi/capsules@0.38.0
```

You can now disconnect. Replay the bundled [record.json](record.json) against the expected wallet signature and file SHA-256. For your own checks, obtain the signature and any trusted digest separately from the file.

```sh
sig='4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF'
record=node_modules/@qavvi/capsules/examples/solana/public-payment/record.json
digest=ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c
npx --offline --no-install qavvi-public-payment replay "$sig" "$record" --sha256 "$digest"
```

Look for `digestChecked: true`, `lamports: "47729801"`, `slot: 485853042` and `transactionIndex: 7`. Replay verifies the payer’s Ed25519 signature over the transfer and checks the recorded fee, balances, finalized status and position in the block. The optional `--sha256` checks the exact file bytes, including whitespace.

Compare the first file with [reference.json](reference.json) while still offline.

```sh
reference=node_modules/@qavvi/capsules/examples/solana/public-payment/reference.json
npx --offline --no-install qavvi-public-payment compare "$sig" "$record" "$reference"
```

The two reads came from `api.mainnet.solana.com` and `api.mainnet-beta.solana.com` at status context slots 486907661 and 486908952. Both describe the same transfer and the same 647 signatures in the same order. Expect `matches: true` and `identicalBytes: false`. Both endpoints belong to Solana, so these reads cannot demonstrate provider independence. The SHA-256 of `reference.json` is `92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b`.

The SDK takes those same bytes as a `Uint8Array`. Run this in the same shell.

```sh
node --input-type=module - "$sig" "$record" "$digest" <<'JS'
import { readFileSync } from "node:fs"
import { replayPublicPaymentRecord } from "@qavvi/capsules/public-payment"

const [expectedSignature, path, expectedSha256] = process.argv.slice(2)
const record = readFileSync(path)
console.log(replayPublicPaymentRecord({ expectedSignature, record, expectedSha256 }))
JS
```

### Pin both records before comparing

Use this option when you need to check the two exact files you saved. Different files can agree about a transfer even after someone changes a read height or reformats the JSON. Get the transaction signature and both SHA-256 values from trusted records separate from the files you are checking.

Capsules 0.38.0 includes both digest options. From the repository root, run the following offline after installing dependencies.

```sh
sig='4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF'
dir=examples/solana/public-payment
first=ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c
second=92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b
node cli/public-payment.mjs compare "$sig" "$dir/record.json" "$dir/reference.json" --sha256 "$first" --reference-sha256 "$second"
```

Expect `record.digestChecked`, `reference.digestChecked` and `matches` to be true. In this example `identicalBytes` is false because the RPC read heights differ. Neither result proves the sources are independent or that consensus finalized the payment.

- In the SDK, pass `expectedSha256` and `expectedReferenceSha256` together to `comparePublicPaymentRecords({ expectedSignature, record, reference, expectedSha256, expectedReferenceSha256 })`. Omit both for an unpinned comparison.
- A wrong digest, even for a file with an extra newline, makes the SDK throw. The CLI exits with status 1 and no report. Supplying only one digest is a usage error with status 2.
- If both digests match but the observations conflict, the SDK returns `matches: false`. The CLI prints the same report with the differing fields and exits with status 1. Investigate the disagreement before relying on either record.

### Execute the signed payment in a local VM

Use `--vm` to check whether LiteSVM can reproduce the reported fee and balances from the original signed transaction. This option requires Capsules 0.38.0 and a trusted file digest. From the repository root, install the optional packages once.

```sh
npm install --no-save --ignore-scripts litesvm@1.6.4 @solana/kit@8.7.0
```

Run offline with `sig`, `dir`, `first` and `second` from [the paired example](#pin-both-records-before-comparing). Place any order flags after `--vm`.

```sh
node cli/public-payment.mjs replay "$sig" "$dir/record.json" --sha256 "$first" --vm
node cli/public-payment.mjs replay "$sig" "$dir/reference.json" --sha256 "$second" --vm
```

Both files describe one v0 transfer. Look for `vm.method` equal to `original`, `vm.transactionId` equal to the wallet signature, and both `vm.vmSignatureVerification` and `vm.balancesMatch` equal to `true`. These examples consume 150 local compute units each. A rejected transfer, mismatched balances or missing VM dependency stops replay with exit 1 and no report. Omitting the digest with `--vm` is a usage error (exit 2).

The VM starts from the supplied balances and assumes ordinary System accounts with empty data. It skips blockhash freshness checks. This can catch inconsistencies that balance arithmetic alone misses. It cannot prove historical state, mainnet execution or consensus. Finality still comes from archived RPC data. Replay never authorizes credit or signing.

### Compare both observations before execution

Two files can each replay successfully using different starting balances. Two files can also agree on a balance change that LiteSVM rejects. Use `compare` with `--vm` to require both agreement and local execution in one offline check. Use the same checkout, optional packages and variables as above.

```sh
node cli/public-payment.mjs compare "$sig" "$dir/record.json" "$dir/reference.json" --sha256 "$first" --reference-sha256 "$second" --vm
```

The command checks both digests, the signed transfer and any order supplied after `--vm`. It compares the block, position and balances before running the agreed transaction once. These two observations were read at different heights. Expect exit 0, `matches: true`, `identicalBytes: false` and a single top-level `vm` result with `balancesMatch: true`. The comparison cannot verify that the sources are independent or establish consensus.

On disagreement, exit 1 includes `matches: false` and `differences`. There is no VM run. An invalid record, wrong digest, order mismatch or failed VM check exits 1 without a report. Omitting either digest with `--vm` exits 2. Require exit 0 before using the result.

### Match a transfer to an order

Two records can agree about a real payment to the wrong recipient. Get the sender, recipient and exact amount from your own order before checking a receipt. This optional check runs offline in Capsules 0.38.0.

From the repository root, reuse `sig`, `dir`, `first` and `second` from [the paired example](#pin-both-records-before-comparing). The following order is a test input for the archived transfer.

```sh
sender=8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk
recipient=BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ
node cli/public-payment.mjs compare "$sig" "$dir/record.json" "$dir/reference.json" \
  --sha256 "$first" --reference-sha256 "$second" \
  --expect-sender "$sender" --expect-recipient "$recipient" --expect-lamports 47729801
```

The signed instruction sends 47,729,801 lamports. The payer's reported debit of 47,734,801 includes a separate 5,000 lamport fee. Use the transfer amount. Changing it by one lamport or swapping the addresses makes the command exit with status 1 and no report.

- Append all three flags in the order shown to `replay`, `compare` or `verify-bundle`. For private order details, use the SDK to avoid putting values in shell history or process arguments.
- Pass `expectedSolTransfer: { sender, recipient, lamports: "47729801" }` to `replayPublicPaymentRecord`, `comparePublicPaymentRecords` or `verifyPublicPaymentBundle`. Use distinct Ed25519 wallet addresses and a positive decimal string without leading zeros. The SDK throws on a mismatch.
- Require `solTransferMatched === true` when checking an order. The field is absent by default. For a comparison, also require `matches === true`. Both signed transfers can match the order while the reported slots or balances disagree.

The order stays local. The historical hardware audit did not sign your order. A match cannot establish that a transfer belongs to a unique invoice, prove consensus or authorize credit.

### Check an invoice slot window

An older transfer can match the sender, recipient and amount on a new invoice. With Capsules 0.38.0 you can require the reported transfer slot to fall within an inclusive range. Set both bounds from your own invoice before accepting evidence.

Reuse the variables from [the order example](#match-a-transfer-to-an-order). This test interval starts at the archived payment's reported slot.

```sh
node cli/public-payment.mjs compare "$sig" "$dir/record.json" "$dir/reference.json" \
  --sha256 "$first" --reference-sha256 "$second" \
  --expect-sender "$sender" --expect-recipient "$recipient" --expect-lamports 47729801 \
  --first-slot 485853042 --last-slot 485853142
```

Expect `matches`, `solTransferMatched` and `reportedSlotInWindow` to be true. Raise the first slot to `485853043` and the command exits with status 1 without a report. Later RPC reads and hardware audits cannot extend the invoice period.

- With `replay`, `compare` or `verify-bundle`, put both flags after all three order flags. Use decimal integers from 1 to 9007199254740991 without leading zeros. Equal bounds select one slot. Missing, reversed or malformed bounds are usage errors (status 2).
- With the same three SDK functions above, supply `paymentSlotWindow: { firstSlot: 485853042, lastSlot: 485853142 }` alongside `expectedSolTransfer`. Use numbers for the slots. The SDK throws if either record falls outside the interval.
- Require the window verdict on the top-level result. When both slots are in range but the records disagree, `compare` reports the differences and exits with status 1. The individual records can pass the window check while the joint verdict is absent. Without a window the field is always absent.

The wallet signs the transfer message. The reported slot comes from RPC. Keep trusted file digests separately and track signatures already used for payment. A window cannot prove consensus, prevent reuse within the interval or authorize credit.

## Verify the hardware audit offline

A colleague can check the recorded transfer and Qavvi's signed audit together, even on a disconnected machine. Use public audits only. The file contains readable transaction data. Keep wallet backups, private reviews and order information out of it.

After installing Capsules, run this step online. The CLI reads the two public files locally and requests Intel verification data from Qavvi. It sends neither file. It checks the audit before saving a new file and refuses to overwrite an existing one.

```sh
sig='4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF'
dir=node_modules/@qavvi/capsules/examples/solana/public-payment
npx --no-install qavvi-public-payment bundle "$sig" "$dir/record.json" "$dir/audit.json" payment.json
```

Save the printed `sha256` separately. Give the recipient the expected transaction signature and the digest through a trusted channel. Computing the digest from a file someone just sent you cannot tell you whether they sent the intended file.

Disconnect and run this in the same shell. Replace the placeholder with the 64 lowercase hex characters from the trusted digest. The optional `--reference` checks a second record and stops on disagreement.

```sh
pin='REPLACE_WITH_TRUSTED_BUNDLE_SHA256'
npx --offline --no-install qavvi-public-payment verify-bundle "$sig" payment.json --sha256 "$pin" --reference "$dir/reference.json"
```

The result includes `hardwareVerified: true`, `auditSignature: "ML-DSA-65"` and `referenceChecked: true`. The signed audit binds the transfer message, policy and reported block position. The wallet signed the transfer with Ed25519. The saved RPC observations supply balances, the fee and finality. A successful check cannot establish consensus, independent providers, a pre-signing review or permission to credit an order.

The verifier uses the current system clock, the SDK's pinned worker and measurements, and the Intel certificate chain. Offline checks cannot learn about newer revocations. When the Intel verification data expires, run `bundle` again online with the original public files and a new filename. If verification succeeds, distribute the new digest. This refreshes the verification data while preserving the original time of the audit.

### Pin the exact reference file

The CLI flag, SDK option and result fields in this section require Capsules 0.38.0. Run this command from the checkout root with the same `sig`, `payment.json` and trusted bundle `pin` as above. Use a separately trusted SHA-256 for the reference. This one belongs to the example [reference.json](reference.json).

```sh
refPin=92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b
node cli/public-payment.mjs verify-bundle "$sig" payment.json --sha256 "$pin" \
  --reference examples/solana/public-payment/reference.json --reference-sha256 "$refPin"
```

The bundle digest covers only the bundle. With `--reference` alone, a second file can agree on the transfer even if its formatting or RPC read height differs. Adding `--reference-sha256` also requires an exact byte match, including any final newline. In the SDK, pass `expectedReferenceSha256` alongside `reference` to `verifyPublicPaymentBundle`.

When a reference is present, `referenceSha256` identifies its bytes and `referenceDigestChecked` tells you whether a caller-supplied digest matched. If `referenceIdenticalBytes` is true, you compared a copy of the bundled record. Different bytes alone cannot prove independent sources.

### Use the SDK

`createPublicPaymentBundle({ expectedSignature, record, audit })` takes the original file bytes as `Uint8Array` values. Serialize the returned object once with `JSON.stringify` and keep the SHA-256 of the exact UTF-8 bytes you save. Preserve field order, whitespace and any final newline. The limits are 5 MiB per record, 64 KiB for the audit, 512 KiB for Intel data and 8 MiB total.

```sh
node --input-type=module - "$sig" "$pin" "$dir/reference.json" <<'JS'
import { readFileSync } from "node:fs"
import { verifyPublicPaymentBundle } from "@qavvi/capsules/public-payment"

const [expectedSignature, expectedSha256, reference] = process.argv.slice(2)
console.log(await verifyPublicPaymentBundle({
  expectedSignature, expectedSha256,
  bundle: readFileSync("payment.json"),
  reference: readFileSync(reference)
}))
JS
```

## Capture and compare records

Reconnect for `capture`. It reads the mainnet genesis hash, transaction, signature status and block from Solana RPC. Choose a new file in a trusted directory and keep the printed SHA-256 separately. The second command runs offline.

```sh
npx --no-install qavvi-public-payment capture "$sig" fresh.json
npx --offline --no-install qavvi-public-payment compare "$sig" fresh.json "$record"
```

`compare` replays both files and lists any `differences` in the message hash, slot, blockhash, transaction index, ordered block signatures or absolute balances. A later status context slot or different formatting can give `matches: true` with `identicalBytes: false`. A mismatch exits with code 1.

In `@qavvi/capsules/public-payment`, `await capturePublicPaymentRecord({ signature })` returns the record object. Pass the original bytes of each saved file to `comparePublicPaymentRecords({ expectedSignature, record, reference })`. Each UTF-8 JSON file can be up to 5 MiB.

To import an existing RPC archive offline, first match each response to its request yourself. Call `importPublicPaymentRecord({ expectedSignature, genesis, transaction, status, block })` with the original UTF-8 bytes of each JSON `result` value as a `Uint8Array`. Include the quotes around the genesis hash. Omit the RPC envelopes and avoid parsing and reserializing the values. Each of `getGenesisHash`, `getTransaction` and `getSignatureStatuses` has a 32 KiB limit. The limit for `getBlock` is 4 MiB.

The wallet signature authenticates the message. A `qavvi-public-payment-record-v1` file contains only selected, normalized RPC fields. These checks cannot establish who supplied the data, whether two sources are independent or whether Solana reached consensus. They never check hardware evidence, authorize signing, move funds or credit an order.

## Replay the checks

Reconnect to inspect the live transaction and verify the separate hardware audit. Use the [signature from the offline example](#replay-the-record-offline).

```sh
npx --no-install qavvi-public-payment inspect "$sig"
npx --no-install qavvi-public-payment verify "$sig" node_modules/@qavvi/capsules/examples/solana/public-payment/audit.json
```

Obtain the expected signature separately from any file you receive. Both commands read the network and print the public addresses, amount and signature. They cannot sign, submit, retry, or credit a payment. Verification uses current Intel collateral and can fail if it or transaction history is unavailable. The [archived transaction](transaction.json) contains just the transaction response for reproducibility. The live commands never substitute it for a fresh lookup.

1. The client checks the mainnet genesis hash and requests the finalized transaction. It verifies the Ed25519 signature over the exact v0 message, checks the System Program instruction and compares the fee and all three account balance changes. This format covers a single native SOL transfer between ordinary wallets.
2. The client checks [signature status](https://solana.com/developers/docs/rpc/http/getsignaturestatuses) and requires the signature exactly once in the [finalized block](https://solana.com/developers/docs/rpc/http/getblock). It compares the index if [getTransaction](https://solana.com/developers/docs/rpc/http/gettransaction) provides one. These are checks against a Solana RPC. They do not independently prove consensus.
3. For `verify`, the client also verifies the pinned Intel TDX measurements, ML-DSA-65 signatures and commitment against the exact message, sender, recipient and amount. The challenge is SHA-256 over UTF-8 encoded compact JSON of `["qavvi-public-payment-audit-v1", mainnetGenesis, signature, slot, blockhash, transactionIndex]`. The client supplies the block context. The enclave reviews the transfer and binds that challenge. It does not query Solana.

## Compare a separate provider

Run `node node_modules/@qavvi/capsules/examples/solana/public-payment/corroborate.mjs` to compare the archived transaction with [PublicNode](https://solana.publicnode.com/). This sends the fixed public signature and slot to PublicNode. It compares the exact signed bytes, absolute balances, fee, blockhash and transaction position. It accepts no other transaction. Both providers matched during the original replay. A matching response corroborates the RPC observation and cannot establish consensus on its own.

## Check the RPC reader offline

Run these tests from the full Agent Kit checkout with dependencies installed to exercise the RPC reader without contacting either provider.

```sh
node --test tests/capsule-transaction-rpc.test.mjs tests/capsule-public-block.test.mjs tests/capsule-public-corroborate.test.mjs tests/capsule-public-record.test.mjs
```

The public audit checks the original UTF-8 responses for network identity, transaction, signature status and block. Duplicate fields anywhere in the JSON fail, including keys that match only after decoding escapes. Status and block `slot` numbers must be unsigned safe integers written without fractions or exponents. A block may omit its slot. The separate provider comparison checks the same response rules for its three requests and skips the status lookup.

Limits include the JSON-RPC envelope. Each response can nest 32 levels and use 32 KiB, except the signatures-only block, which can use 4 MiB. Before parsing a block the reader allows at most 65,536 opening braces, opening brackets and commas combined outside strings. This leaves room for the signature list while bounding the work for dense arrays of small values.

The tests use simulated responses. They check when the reader stops, without establishing fresh mainnet evidence or consensus finality.

## Audit a different transfer

```sh
npx --no-install qavvi-public-payment audit "$sig" new-audit.json
npx --no-install qavvi-public-payment verify "$sig" new-audit.json
```

Use a fresh file path. The audit creates a new review on sealed hardware after the network checks, with a fresh salt intended for disclosure. Only request it for a transaction you want to associate publicly with an audit. Never upload or publish private payment reviews, openings, passphrases or recovery archives. For an order that needs the original review, use the [private payment verification flow](../../../docs/mainnet-payments.md).

The wallet signed with Ed25519. ML-DSA-65 covers the later audit. This evidence does not show that the payer used Qavvi, that a review preceded the wallet signature, or that Solana used native post-quantum consensus. A repeated audit of the same payment is never another payment.

For an independent offline check of the archived transaction with [Solana Kit](https://github.com/anza-xyz/kit), run the following from the repository root. This checks the saved transaction and its signature. Live finality and Intel verification still require the steps above.

```sh
npm ci --prefix tests/interop/solana-kit --ignore-scripts
node --test tests/interop/solana-kit/public-payment.test.mjs
```
