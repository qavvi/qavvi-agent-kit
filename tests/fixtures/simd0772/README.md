# SIMD-0772 verifier test cases

For the merged proposal at `22a89cb`, use the [44-byte peer fixtures and Rust adapter](peer/README.md). This directory preserves the original 76-byte vectors and comparison command.

Can two clients agree on which block to report when a validator rotates its
key and a proof arrives late? These seven synthetic cases target the
[proposed rules at 2d40958](https://github.com/solana-foundation/solana-improvement-documents/blob/2d40958ce17c733d52a230d374ba1961734c3844/proposals/0772-post-quantum-consensus-safety.md#verifying-a-direct-post-quantum-proof)
and the [key rotation discussion](https://github.com/solana-foundation/solana-improvement-documents/pull/772#discussion_r4977795064).
They are independent examples from Qavvi. No Solana validator or network
participated. They cover verifier behavior only.

## Run with any client

Download [inputs.json](inputs.json) and [cases.json](cases.json). No SDK,
RPC, private keys or network access are required to read the vectors.

1. Start each case with an empty verifier. The first listed epoch is the
   activation epoch. Epoch N covers slots 100N through 100N + 99. Treat
   each record as the complete admitted set for that test. Each row holds
   an account alias, a key alias and an integer stake weight, in that order.
2. Look up aliases in the inputs file. Addresses and block IDs are base58.
   Keys are raw 1,312-byte ML-DSA-44 public keys encoded as base64. Each
   vote has three base64 datagrams in chunk order, with the 76-byte headers
   intact. Each test uses the recorded shred version. The signature covers
   the little-endian u64 slot followed by the 32-byte block ID, with the
   ASCII context specified in the file.
3. Process steps in order, retaining state between steps. Each `vote` selects
   a packet set by epoch. Only B votes. Count distinct eligible accounts
   once, using the key for the block epoch. A and C are silent and still
   contribute to their respective denominators.
4. Compare the expected results after each step. `current` and `next` give
   [signed stake, all admitted stake]. `direct` records whether both
   thresholds were reached. `lastSlot` gives the highest reportable slot.
   `gap` gives the earliest missing epoch blocking a later direct proof.
   A null field means no such slot or gap exists. A client may discard
   invalid packets or reject a proof. Neither outcome can grant weight
   to an invalid vote.

## Compare another implementation

Start with the late proof case. From this folder, use Node.js 22 or later
to export one file containing the packet bytes, validator records and
arrival order. No npm install is needed.

```sh
node compare.mjs input late-proof-across-rotation > replay.json
node compare.mjs expected late-proof-across-rotation > expected.json
```

Feed only `replay.json` to your client. Each entry in `cases` has a
`name`, `records` and ordered `steps`. For each step, deliver all three
datagrams from `votes[step.vote]` and record the resulting state. Write
the results to `observed.json` in the shape of `expected.json`, including
the full proposal revision. Use numbers for votes and stake, and decimal
strings or `null` for `lastSlot` and `gap`.

```sh
node compare.mjs check late-proof-across-rotation < observed.json
```

After the second vote the direct proof passes, but `lastSlot` stays
at `"1050"` with `gap` set to `"11"`. The late vote at slot 1199 clears
the gap and advances `lastSlot` to `"1204"`.

Omit the case name from all three commands to compare all seven cases
in file order. The checker exits with a nonzero status on the first
difference, including skipped or reordered steps. It compares reported
results only. Each client must verify the packets itself.

## Expected results

| Case | Expected behavior |
| --- | --- |
| Rotation at threshold | B signs with B0 in epoch 11. B1 takes effect in epoch 12. Count B in both epochs at exactly 60 of 100. |
| First tally short | 59 of 100 in the first epoch prevents a direct proof. |
| Second tally short and repeated vote | 59 of 100 in the second epoch prevents a direct proof, even after all three packets arrive again. |
| Larger next denominator | The same 60 units fall short when total admitted stake grows to 101. |
| Signature only valid with next key | Reverse the key schedule. B0 can no longer authorize epoch 11. |
| Voter leaves | B disappears from the next set and contributes zero to both tallies. |
| Late proof across rotation | Receive proofs for epochs 10, 12, then 11. Report slot 1050, hold at 1050, then advance to 1204 when the missing proof verifies under B0. |

The public keys and packets come from vote account B in the
[synthetic capture](https://github.com/qavvi/qavvi-agent-kit/blob/6775ecbbd55bddba5599ec5efd8a217408e4caa5/examples/solana/consensus-demo/proof.json).
The cases supply their own synthetic stake and key histories. They assume
authenticated records and do not test admission, replay, ancestry or execution.

## Reproduce in this repository

Use Node.js 24.8 or later with OpenSSL ML-DSA support for both implementations.
From the root of a clean checkout, run

```sh
npm ci --ignore-scripts
node --test tests/simd0772-vectors.test.mjs
```

The [test adapter](../../simd0772-vectors.test.mjs) feeds every packet,
including repeats, to the Noble-based receiver. The OpenSSL implementation
checks distinct certificates and the reporting sequence separately on
supported Node versions. Node 22 runs the receiver only.
