# Signed PQ402 samples

These two public binaries are unchanged from [PQ402 commit `61f9d65`](https://github.com/pq402/pq402/tree/61f9d6522e7a5b2ca87d4a02fdb2c7cdf02e610f). Copyright (c) 2026 PQ402. The [upstream MIT license](./LICENSE) applies to both.

| Original file | Bytes | SHA-256 of the complete signed transaction |
| --- | ---: | --- |
| [SDK test fixture](https://github.com/pq402/pq402/blob/61f9d6522e7a5b2ca87d4a02fdb2c7cdf02e610f/packages/sdk/test/fixtures/edgenet-v2-tx.bin) | 4,732 | `22c5769579e7f1463fd511222ca060e2706806062cd0ddfe6271f873b919e43e` |
| [Rust wire example](https://github.com/pq402/pq402/blob/61f9d6522e7a5b2ca87d4a02fdb2c7cdf02e610f/crates/pq402-wire/examples/edgenet_settlement.bin) | 7,632 | `c595f3cec3993940ac5e6734f9bdb402eba369ceb948ad6d198ed124d2f29808` |

Run `node benchmark.mjs` from the parent directory after installing the example and repository dependencies. Both clients verify all three ML-DSA-44 signatures. The benchmark changes one signature at a time on fresh copies and checks that both clients reject it. It also checks that the other signature on the two-signer transaction remains valid.

The first sample has a 998-byte message. The second has a 164-byte message authorizing a 1,000 lamport System transfer from signer 1 to signer 0, the fee payer. Each typed signature occupies 3,734 bytes, including a scheme byte, a bump byte, a 1,312-byte public key and a 2,420-byte signature. The second sample leaves 560 bytes under the 8,192-byte Edgenet limit used by the inspector.

The local benchmark records 51 whole-transaction timings per client and sample after 10 warmup runs. The median and 95th percentile use nearest ranks. Both paths parse the transaction and verify all its signatures. Qavvi also computes a message digest and checks the canonical signer bump. Both clients use versions of Noble. The numbers describe this machine and these client paths only.

Add `--live` to compare the second sample with the transaction and block at slot `769025` on [Solana Edgenet](https://edgenet.solana.com). Both records come from the same RPC. This optional check can fail after a cluster reset or history pruning. The signed files remain verifiable offline. Neither mode verifies a hardware review, consensus finality or mainnet settlement.
