# Replay a late SIMD-0772 vote in three verifiers

Qavvi and [0xNyk's Rust verifier](https://github.com/0xNyk/simd-0772-verifier/tree/ec45f9b6b1d9b7ea670bc88217e86e234e1f1847) advanced to slot 1204. The [registry SDK](https://github.com/socialitehermit/pq-vote-registry/blob/38b2e871fa33d70b6bbceb16dc84b3ae55e88759/verifier-sdk/src/finality.rs#L785-L814) verified the late vote under B0 but admitted zero stake and held at slot 1050.

This follows [0xNyk's differential test](https://github.com/0xNyk/simd-0772-lean/tree/a696bd512a91d074358dbe78250dc8b176cf1f42/crosscheck-pq). We reused the [signed peer packets](../../fixtures/simd0772/peer/README.md) without signing new votes. [SIMD-0772 at 22a89cb](https://github.com/solana-foundation/solana-improvement-documents/blob/22a89cbdb526db9f08ec05e5cc3f813ade5e5568/proposals/0772-post-quantum-consensus-safety.md#verifying-a-direct-post-quantum-proof) selects the vote epoch's key and counts eligible accounts in both epochs. This SDK revision requires signatures under both keys when the key changes.

| Arrival | Qavvi and 0xNyk | Registry SDK |
| --- | --- | --- |
| Slot 1050 in epoch 10 | Report 1050 | Report 1050 |
| Slot 1204 in epoch 12 | Hold 1050 pending epoch 11 | Hold 1050 pending epoch 11 |
| Slot 1199 in epoch 11 | Count 65/100 and 63/100, report 1204 | Count 0/100 and 0/100, still missing epoch 11 |

The direct controls replay slot 1199 alone. With B0 in epoch 11 and B1 in epoch 12 the disagreement persists. Changing only B's epoch 12 key to B0 makes all three count 65/100 and 63/100 and report 1199. We isolate this vote because slot 1204 already carries a B1 signature. All three reject the original next-key-only case.

## Reproduce

Run from the repository root with Node.js 24.22.1, Git and stable Rust. Setup fetches both repositories at exact commits and uses their Cargo lockfiles.

```sh
npm ci --ignore-scripts --no-audit --no-fund
work=$(mktemp -d)
runner=tests/interop/simd0772/replay.mjs
node "$runner" prepare "$work"
```

Run offline in the same shell. The first two commands should pass. The final comparison **exits 1** for nine differences across two of six steps. Inspect the `differences` array in the output file for each expected and observed field.

```sh
node --test tests/interop/simd0772/replay.test.mjs
node "$runner" check-recording "$work" > "$work/observed.json"
node "$runner" compare "$work" > "$work/comparison.json"
```

Both replay commands check Qavvi and 0xNyk against the fixture expectations. Only `check-recording` checks the SDK against its own [recorded trace](registry-observed.json). The original fixture checker is unchanged.

The [SDK adapter](qavvi_registry.rs) checks all three packet headers, resolves the authenticated peer using the vote slot, then passes a complete vote to the SDK. The SDK computes both tallies and tracks verified proofs. Its separate `signatureValid` diagnostics give verification results under the current and next keys in that order. These synthetic inputs assume trusted epoch records and peer identities. They establish no live network finality or transaction inclusion.
