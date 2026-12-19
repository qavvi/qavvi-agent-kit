# Build a consensus proof from captured votes and data shreds

Use `qavvi-build-consensus` to assemble a portable proof of transaction inclusion under [draft SIMD-0772](https://github.com/solana-foundation/solana-improvement-documents/blob/2d40958ce17c733d52a230d374ba1961734c3844/proposals/0772-post-quantum-consensus-safety.md#reporting-finality-across-epochs). Supply independently authenticated epoch pins, the expected block, the exact signed transaction, vote datagrams, replay metadata and all data shreds for that block. The builder verifies the assembled proof before publishing a new file. The process runs offline.

**The result covers signatures, finality under the supplied pins and physical inclusion.** It cannot establish network activation, validator admission, successful execution or payment settlement. An instruction may be present in a block even if its execution failed. Keep the trust file and expected transaction separate from the proof.

## Reproduce the synthetic example

Use a local installation of `@qavvi/capsules`, Node.js 24.8 or newer with OpenSSL ML-DSA support and a POSIX filesystem. These commands copy only the inputs into a fresh directory. The replay digest identifies this example alone.

```sh
BIN="$(pwd)/node_modules/.bin"
DEMO="$(pwd)/node_modules/@qavvi/capsules/examples/solana/consensus-demo"
OUT=$(mktemp -d)
cp "$DEMO/replay.json" "$DEMO/target.json" "$DEMO/signed.bin" "$OUT/"
cp "$DEMO/votes.capture" "$DEMO/shreds.bin" "$DEMO/block.json" "$OUT/"
export PATH="$BIN:$PATH"
cd "$OUT" || exit 1
PIN=23d1d62c8a9b27a33123f14f4d76c9d98699cd96caef03cd8356a658268f05f1

qavvi-bootstrap-finality --replay replay.json --sha256 "$PIN" \
  --trust-out trust-local.json --epochs-out epochs.json

qavvi-build-consensus --trust trust-local.json --target target.json \
  --wire signed.bin --epochs epochs.json --votes votes.capture \
  --shreds shreds.bin --block block.json --out rebuilt.json

qavvi-verify-consensus --trust trust-local.json --proof rebuilt.json \
  --target target.json --wire signed.bin
```

In an Agent Kit checkout, set `DEMO` to `$(pwd)/examples/solana/consensus-demo` and use `node /absolute/path/to/cli/bootstrap-finality.mjs`, `node /absolute/path/to/cli/build-consensus.mjs` and `node /absolute/path/to/cli/verify-consensus.mjs` for the corresponding commands.

Expect slot **1200**, two authenticated parent links and a direct certificate at slot **1204**. The capture contains 18 framed datagrams and 96 data shreds. The target transaction sits in the batch beginning at shred 32. The final command checks the direct certificate with Noble and OpenSSL. The report keeps `networkActivationVerified`, `executionVerified` and `settlementVerified` false.

The supplied capture is synthetic. The checkout's `scripts/consensus-capture-demo.mjs` uses the existing demo vote chunks and reconstructs the full target slot from the signed example. It verifies the same block ID, FEC roots and result before creating the capture files. Fresh test leader signatures lie outside the committed shred slices, so compare verified coordinates and results across builds. The capture is unsuitable for establishing real network history.

## Prepare your own files

| Input | Required contents |
| --- | --- |
| `--trust` | Independently authenticated network, voting activation and epoch pins, up to 5 MiB. Follow [the validator replay import](finality-bootstrap.md). |
| `--target` | JSON containing exactly `slot` as a canonical decimal u64 string and `blockId` as a 32-byte base58 ID. Limit 1 KiB. |
| `--wire` | Original signed legacy, v0 or supported v2 transaction, raw bytes up to 8192. Never supply a wallet or key file. |
| `--epochs` | JSON array of complete admitted epoch records in order from voting activation through the direct certificate's epoch plus one. Include all nonvoters. Limit 64 MiB. |
| `--votes` | Up to 64 MiB of [Qavvi-framed datagrams](finality.md#integrate-a-validator-feed). Prefix each 336-byte or 1156-byte packet with its two-byte little-endian length. The observer has capacity for 16,384 verified votes. |
| `--shreds` | Concatenate every 1203-byte data shred of the target slot, starting at index zero, without separators, parity shreds or transport headers. Supply complete groups of 32, at most 32,768 shreds. |
| `--block` | Replay metadata and any required ancestor links as described below. Limit 32 MiB. |
| `--out` | A new proof JSON file, at most 64 MiB, in an existing trusted physical directory. Publishing requires hard links and directory sync. Existing files are never replaced. |

For a directly certified target, include exactly `parentSlot`, `parentBlockId` and `firstShredIndex` in the block JSON. Use the effective parent from validator replay, including any parent update. The index is the zero-based first data shred of the complete entry batch containing the transaction. It must be a multiple of 32. The verifier authenticates the preceding delimiter when the index is nonzero.

For an ancestor, also include `descendant` with the directly certified slot and block ID, and `links` in descending order. Each link names the child `slot` and `blockId`, the effective `parentSlot` and `parentBlockId`, and all child `fecRoots` in block order. See [the example metadata](../examples/solana/consensus-demo/block.json). Use canonical decimal strings for slots and 32-byte base58 IDs for roots and block IDs. Supply at most 65,536 links, 1,024 FEC sets per child and 262,144 roots in total.

The verifier rebuilds [Agave's outer Merkle tree](https://github.com/anza-xyz/agave/blob/a2d903634284021235b00e57da3e26633c6046ad/ledger/src/blockstore.rs#L2240-L2282) for each child. The direct votes bind the first child. Each checked parent commitment binds the next slot and ID. Slots can skip, but the path must reach the exact target at or after the trusted activation slot. A competing or skipped direct certificate in the covered interval prevents publication, including one that the compact exported bundle would omit.

The builder reads the entire capture. Invalid framing or truncation stops the build. The observer drops irrelevant or invalid votes and counts distinct verified voters toward the two stake thresholds. Missing quorums, missing epoch coverage or a mismatched transaction prevent publication. No verifier can detect a conflicting vote withheld from the capture.

The CLI prints a short report and the SHA-256 digest of the new proof. Protect that digest separately if you need to check file integrity later. **Review disclosure before sharing a proof.** The retained batch may include other transactions, public keys, signatures and instruction data. The proof also carries validator records, vote chunks and the preceding shred when required.

## Assemble in JavaScript

```js
import { buildConsensusProof } from "@qavvi/capsules/finality"

const { proof, result } = await buildConsensusProof({
  trust, target, wire, epochs, votes, dataShreds, block,
})
```

Pass the JSON inputs as parsed objects, `wire` and `votes` as byte arrays and `dataShreds` as an ordered array of individual byte arrays. The full checkout exports the same function from `qavvi-agent-kit/solana/finality`. Give another verifier the portable `proof`. That verifier should check it against its own trust pins, target and transaction with [the consensus verifier](consensus.md).
