# Verify an included SOL transfer

A validator can vote for a block that contains a failed transaction. Capsules checks the block, locates the exact signed transaction, then checks what happened to the accounts. Each step requires different evidence.

| Question | Evidence |
| --- | --- |
| Did the block meet the draft finality rules? | ML-DSA-44 votes, both stake thresholds, continuity from activation and independently authenticated epoch records |
| Are these exact bytes in the block? | A complete entry batch, its boundary, shred proofs and the double Merkle block ID |
| Did the transfer succeed and remain effective? | Your own trusted validator replay or a receipt signed by a replay operator whose key you pinned separately |
| Is it the payment you intended? | A valid payer signature, the expected transaction ID, sender, recipient, amount and fee cap. You can also check the private Capsule review locally. |

These checks implement [SIMD-0772 draft 2d40958](https://github.com/solana-foundation/solana-improvement-documents/blob/2d40958ce17c733d52a230d374ba1961734c3844/proposals/0772-post-quantum-consensus-safety.md) with a Qavvi evidence format. Keep [existing mainnet settlement](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/mainnet-payments.md) separate. No command here sends funds, credits an order or establishes network activation.

## Try a signed transfer

Use Node.js 22.13 or later in a clean project.

```sh
npm install https://qavvi.xyz/sdk/qavvi-capsules-0.29.0.tgz
npx --no-install qavvi-verify-settlement --demo
```

This checks a recorded local transfer. Two synthetic validators signed the block using ML-DSA-44. The v0 transfer has an Ed25519 payer signature. A separate ML-DSA-44 key signed the [LiteSVM](https://github.com/LiteSVM/litesvm) execution record. All demo identities and the block are synthetic. The example is in [settlement-demo](https://github.com/qavvi/qavvi-agent-kit/tree/main/examples/solana/settlement-demo).

To run the signed transfer again on your own machine and compare every recorded balance, install the optional VM in the same project.

```sh
npm install --ignore-scripts litesvm@1.6.4 @solana/kit@8.7.0
npx --no-install qavvi-verify-settlement --demo --replay
```

Look for `localVmReplayMatched: true`. The recipient gains 10,000,000 lamports. The payer loses 10,005,000 lamports including the fee. LiteSVM runs the single transfer from a known local starting state. It cannot reconstruct an arbitrary live block or its parent bank from the proof.

## Verify a proof someone sends you

```sh
npx --no-install qavvi-verify-settlement --trust trust.json --expected expected.json --proof proof.json
```

Keep these three inputs separate.

1. **trust.json** comes from your own [authenticated validator state](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality.md#establish-trust-before-collecting-votes). Check voting activation, genesis, shred version and the epoch pins.
2. **expected.json** comes from your checkout and independently configured replay key. It contains `target` with the slot and double Merkle block ID, `wire` with the complete signed transaction as base64, `intent` with transactionId, sender, recipient, lamports and maxFeeLamports, and `replayPublicKey` with a base64 ML-DSA-44 public key. Use decimal strings for slots and lamports. Keep your own copy of the exact transaction the wallet signed.
3. **proof.json** can come from an untrusted party. It contains `bundle` (block evidence), `inclusion` (shreds) and `receipt` (operator execution statement). The CLI caps this file at 64 MiB. Never use trust records or an operator key provided by the party seeking credit without independent authentication.

The CLI prints a summary and exits unsuccessfully on missing evidence or mismatches. Treat proof files as sensitive. Shreds include neighboring transactions, and the receipt includes account balances. Keep private review openings, seeds and API credentials out of all three files.

```js
import { verifySettlementArchive } from "@qavvi/capsules/finality"

const result = await verifySettlementArchive({ trust, expected, proof })
console.log(result.location, result.executionSource, result.transfer.recipientCreditLamports)
```

## Build an inclusion proof

Start with Agave blockstore data. Pin the exact block ID independently. A transaction signature, recent blockhash or slot alone cannot identify the vote target. Supply the effective parent, ordered data shreds for the full slot and the starting data shred index of the entry batch that contains your transaction. Exclude coding shreds.

```js
import { createTransactionInclusion, verifyFinalizedTransaction } from "@qavvi/capsules/finality"

const inclusion = createTransactionInclusion({
  target: { ...target, shredVersion: trust.shredVersion },
  parentSlot, parentBlockId, dataShreds, firstShredIndex, wire
})
const input = { trust, target, wire, inclusion, bundle }
const included = await verifyFinalizedTransaction(input)
console.log(included.location, included.transactionDigest)
```

Here `wire` is a Uint8Array and `dataShreds` is an array of 1,203-byte Uint8Arrays. The builder reduces the capture to one complete batch, the preceding batch delimiter when applicable, the ordered FEC roots and the parent coordinates. The verifier checks the Merkle paths and parses entry and transaction boundaries. It rejects incomplete batches, duplicated matches within the batch and transaction-shaped byte sequences embedded in another instruction. The result gives the first data shred index in the slot, the entry index within its batch and the transaction index within that entry. All three use zero-based indexing.

Supply either a local `bundle` or a `service` object with `baseURL` and `token` for the [local block proof service](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality.md#run-a-local-proof-service). The service receives the requested slot and block ID. It never receives the private review, transaction bytes, intent or replay key. The caller still provides the inclusion proof.

`verifyTransactionInclusion(inclusion, { ...target, shredVersion }, wire)` checks physical inclusion alone. Use it only with an independently authenticated target. `verifyFinalizedTransaction` also checks draft votes. Neither authenticates the payer or proves execution.

## Check execution locally

Pass a trusted replay adapter. The SDK calls it with the exact genesis hash, slot, block ID and three indices after verifying the block and transaction. Read the record from the effective execution of that block against an authenticated parent state. Reject a missing, failed, discarded or ambiguous record.

```js
import { verifyFinalizedTransfer } from "@qavvi/capsules/finality"

const payment = { ...input, intent, replay: readFromYourValidator }
const settled = await verifyFinalizedTransfer(payment)
```

Implement `readFromYourValidator(location)` against your own replay index. Return the stored coordinates, complete signed `wire` bytes, `err: null`, `retained: true`, `feeLamports`, `preBalances` and `postBalances`. The two lists contain three decimal strings each, ordered by payer, recipient and System Program. Use the recorded balances immediately before and after this transaction. The recipient must gain the exact amount, the payer must lose the amount plus the actual fee and the program balance must stay unchanged. The callback is a trust boundary. Never synthesize a record from the requested location or pass through unauthenticated RPC data.

For an optional historical check, compare the same transaction against your locally retained Capsule.

```js
import { verifyReviewedFinalizedTransfer } from "@qavvi/capsules/finality/review"

const checked = await verifyReviewedFinalizedTransfer({
  payment, review, expectedChallenge, workerPin, verifyHardware
})
```

Authenticate the worker pin and challenge independently. Supply a real hardware verifier when required. The hardware flag applies only to the Capsule review. For native Edgenet v2, supply the wallet nonce as the challenge, the native review with an exact amount policy and a hardware verifier. Historical evidence never renews permission to sign.

## Issue a portable receipt

An operator with trusted replay can sign the execution record for an offline verifier. Provide a dedicated ML-DSA-44 key controlled by the operator. Distribute its public key over a separate authenticated channel. Pin the appropriate operator key per network and period, and stop accepting a key if its authority is revoked.

```js
import { issueFinalityReceipt, verifyFinalizedTransfer } from "@qavvi/capsules/finality"

const receipt = await issueFinalityReceipt({
  ...input, intent, replay: readFromYourValidator, replayPublicKey,
  sign: (message, context) => signWithOperatorKey(message, context)
})
const result = await verifyFinalizedTransfer({
  ...input, intent, replayPublicKey, receipt
})
```

Use raw public-key bytes for `replayPublicKey` in this API. The signer returns a 2,420-byte signature and must use the supplied ML-DSA-44 context `QAVVI_SOL_REPLAY_V1`. The SDK verifies the returned signature before releasing the receipt. The message is UTF-8 compact JSON encoding this ordered array.

```text
["qavvi.sol-replay.v1",genesisHash,slot,blockId,firstShredIndex,entryIndex,transactionIndex,wireBase64,null,true,feeLamports,preBalances,postBalances]
```

A valid receipt establishes what the pinned operator signed. An operator can misreport execution. Run your own validator replay when you need independent execution verification. Results distinguish `trusted-local-replay` from `pinned-replay-receipt`. Both report `executionCommittedByBlock: false` and `networkActivationVerified: false`. Your application must enforce order expiry, chain selection, authorization and single-use credit separately.

## Compatibility and limits

- The verifier follows [Agave’s block ID calculation](https://github.com/anza-xyz/agave/blob/a2d903634284021235b00e57da3e26633c6046ad/ledger/src/blockstore.rs#L2378-L2424), [shred Merkle paths](https://github.com/anza-xyz/agave/blob/a2d903634284021235b00e57da3e26633c6046ad/ledger/src/shred/merkle.rs) and [entry framing](https://github.com/anza-xyz/agave/blob/a2d903634284021235b00e57da3e26633c6046ad/entry/src/block_component_parser.rs). It accepts chained Merkle data shreds with six proof entries and 32 data shreds per FEC set, up to 32,768 data shreds. It does not validate leader or retransmitter signatures, all parity data, proof of history or the entire bank.
- The batch parser recognizes legacy and v0 framing up to 1,232 bytes and v1 and [typed v2](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0759-typed-transaction-signers.md) framing up to 8,192 bytes. Parsing is structural. Availability depends on the target network. [UpdateParent](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0337-parent-ready-update-marker.md) can discard changes while leaving transaction bytes in a block.
- Settlement supports one canonical, single-signer System Program SOL transfer in legacy or v0 format and the specific ML-DSA-44 Edgenet v2 transfer profile. It rejects extra instructions, token transfers, swaps and unfamiliar formats. An archived Edgenet transfer inside a synthetic block exercises the typed profile without establishing historical Edgenet finality.
- Use bounded inputs and a worker for large proofs. The SDK provides verification and a replay adapter interface. Your validator supplies the authenticated data. The synthetic demonstration does not connect to a live cluster.
