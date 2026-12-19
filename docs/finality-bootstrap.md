# Establish epoch trust from validator replay

A finalization vote signs a slot and a block ID. Verification also needs the admitted vote accounts, effective stake and keys for the block's epoch and the next epoch. An account that stays silent still contributes to the denominator. Votes alone cannot supply these facts.

Qavvi imports **your independently authenticated validator replay export** into the [offline verifier](finality.md). It checks an external SHA-256 pin before parsing any JSON. It then checks every sampled registration, computes each epoch digest and runs the records through the same loader as the verifier. The importer has no network or signing path.

The adapter follows [SIMD-0772 draft 2d40958](https://github.com/solana-foundation/solana-improvement-documents/blob/2d40958ce17c733d52a230d374ba1961734c3844/proposals/0772-post-quantum-consensus-safety.md). Its JSON schema belongs to Qavvi. A validator integration must supply the export. Qavvi does not ship a ledger replayer, perform validator selection, or assume network activation.

## Try the synthetic example

Use the repository checkout, installed dependencies, Node 24.8 or newer with OpenSSL ML-DSA support, and a POSIX filesystem. This example has invented bank hashes, feature slots and registration history. The digest below identifies this fixture only.

```sh
DEMO=examples/solana/consensus-demo
OUT=$(mktemp -d)
node cli/bootstrap-finality.mjs \
  --replay "$DEMO/replay.json" \
  --sha256 23d1d62c8a9b27a33123f14f4d76c9d98699cd96caef03cd8356a658268f05f1 \
  --trust-out "$OUT/trust.json" --epochs-out "$OUT/epochs.json"
node cli/verify-consensus.mjs \
  --trust "$OUT/trust.json" --target "$DEMO/target.json" \
  --wire "$DEMO/signed.bin" --proof "$DEMO/proof.json"
```

The [sample export](../examples/solana/consensus-demo/replay.json) supplies epochs 10 to 13. Bob's registration changes at slot 1050 in epoch 10. The selection bank at slot 1100 reads the new key for epoch 12. Epoch 11 still uses his old key. The resulting trust file has the same four pins as [the expected trust](../examples/solana/consensus-demo/trust.json). The second command checks the synthetic payment's inclusion at slot 1200 through its directly certified descendant at slot 1204. Removing epoch 11's proof still prevents finality.

The fixture generator, `node scripts/consensus-replay-demo.mjs`, reconstructs synthetic account data from the demo, checks it against the existing trust file, replaces only the demo replay JSON and prints its digest. **Never derive production trust from a proof or this generator.**

## Connect an authenticated replay pipeline

1. Authenticate the cluster, voting activation, draft revision, epoch schedule and starting chain state. Replay the ledger using your validator infrastructure. Retain the connected history of the banks used for selection.
2. At each epoch transition, export the complete admission result and the registration account bytes read by the selection logic before transactions in the new bank. Include the final effective weights after stake activation and deactivation and the [validator admission rules](https://github.com/solana-foundation/solana-improvement-documents/blob/2d40958ce17c733d52a230d374ba1961734c3844/proposals/0357-alpenglow_validator_admission_ticket.md). Capture the admitted count and stake sum directly from the selection result, independently of row serialization. Include zero-weight accounts, nonvoters, entrants and departures as applicable to each set.
3. Hash the exact export bytes on the trusted replay system. Deliver the lowercase SHA-256 digest through an authenticated channel separate from proof distribution. For example, retain the digest in an access-controlled, rollback-protected configuration store. A digest supplied alongside an untrusted file cannot authenticate it.
4. Import the export on the verifier host. Retain the export and pin for audit. Protect the generated trust file independently from proofs and captures. Supply the epoch array to the [observer](finality.md#capture-votes-and-resume-after-a-restart) or proof service.

```sh
npx --no-install qavvi-bootstrap-finality \
  --replay validator-export.json --sha256 "$REPLAY_SHA256" \
  --trust-out new-trust.json --epochs-out new-epochs.json
```

To update, include `--previous earlier-trust.json` and supply a fresh authenticated pin for a complete export beginning at the original activation epoch. The command rejects changed cluster identity, shred version, activation, prior epoch digests or truncation. This check protects the existing verifier commitments. It cannot compare historical bank metadata omitted from the older trust file. Keep the prior replay audit separately.

The CLI prints the audit and SHA-256 digests of both output files. It creates new files in existing physical directories, publishing the trust file last. Each write is atomic. An interrupted command may leave an epoch file alone. Use only outputs from a successful run.

## Export schema

See [the TypeScript declarations](../src/capsules/finality-bootstrap.d.ts) for all required fields. Use literal ASCII names and values in UTF-8 JSON without a BOM. Use canonical unsigned decimal u64 **strings** for all slots, epochs and stake amounts in lamports. Use ordinary JSON integers for counts and shred version. Whitespace between tokens is allowed. Unknown or duplicate fields, escaped spellings and alternate numeric encodings are rejected. Formatting changes the file pin.

| Location | Fields and meaning |
| --- | --- |
| Root | `format` is `qavvi.simd-0772.validator-replay.v1`. `revision` is `2d40958ce17c733d52a230d374ba1961734c3844`. Include base58 `genesisHash` and u16 `shredVersion`. |
| Root feature timing | `registrationActivationSlot` enables registration. `admissionActivationSlot` enables its admission requirement. `activationEpoch` and `activationSlot` describe voting. The importer requires voting activation in epoch 2 or later and the admission requirement active by the first selection bank. |
| `epochSchedule` | `slotsPerEpoch` is at least 32. `warmup` is a boolean. [Solana's epoch schedule](https://docs.rs/solana-epoch-schedule/latest/src/solana_epoch_schedule/lib.rs.html) determines the inclusive bounds, including short warmup epochs. |
| `epochs[]` | Include every effective `epoch` from voting activation through the target epoch plus one. `firstSlot` and `lastSlot` are the scheduled inclusive bounds, even if blocks were skipped. |
| Each selection | `selectionEpoch` immediately precedes the effective epoch. `bankSlot` and base58 `bankHash` identify its first produced bank. `parentSlot` belongs to the preceding epoch. `previousBoundaryHash` is the last exported selection bank hash, or JSON null for the first record. This cross-reference checks ordering. It is separate from the bank's immediate parent. |
| Each admitted set | `admittedCount` and `totalStake` must match `validators[]`. The adapter accepts 1 to 2,000 distinct vote accounts with distinct keys per epoch and positive aggregate stake. |
| `validators[]` | Include base58 `voteAccount`, `effectiveStake` and the sampled `registration` object. |
| `registration` | `address` must be the canonical PDA. `owner` must be the Vote Program. `dataBase64` is padded canonical base64 of all 1,316 bytes, including the four-byte PQF1 header. `lastWriteSlot` records the successful registration write visible at selection. |

A registration write must fall between registration activation and the selection bank's parent, inclusive. A changed key must reflect a new write at or after the previous selection bank where this vote account was observed. The check survives gaps in membership and permits later idempotent writes. Bank hashes must be distinct. This profile supports up to 64 MiB of JSON, 65,536 epochs and 65,536 total validator rows. It requires at least two consecutive effective epochs. Do not move the activation epoch to fit a shorter export.

## SDK and interpretation

```js
import { bootstrapFinality } from "@qavvi/capsules/finality/bootstrap"
import { createFinalityObserver } from "@qavvi/capsules/finality"

const { trust, epochs, audit } = bootstrapFinality(replayBytes, expectedSha256, previousTrust)
const observer = createFinalityObserver(trust, epochs)
```

The full checkout's subpath is `qavvi-agent-kit/solana/finality/bootstrap`. Pass the original byte array and omit the optional third argument on first use. `audit.boundaries` reports the bank, stake, observed key changes and overlap with the preceding set. If `canReachBothThresholds` is false, even unanimous participation by shared accounts cannot reach both 60% thresholds for the previous epoch. A true value only establishes sufficient overlap. The verifier still checks actual signatures and a direct proof in each required epoch.

The importer cannot detect a dishonest source that consistently fabricates a set, stake, timing and totals and also controls the trusted pin. It checks internal consistency without independently proving bank ancestry, selection completeness, feature activation, validator state or authorization of registration writes. The audit keeps `validatorReplayVerified`, `networkActivationVerified` and `blockFinalityVerified` false. A current registration lookup cannot recover prior effective keys. A passing import alone cannot establish inclusion, execution or settlement.
