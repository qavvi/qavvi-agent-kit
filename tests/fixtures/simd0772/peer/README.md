# Replay SIMD-0772 votes in JavaScript and Rust

Can a late vote still count after a validator changes its signing key and the network reassigns its peer identity? Both implementations report slot 1050, wait for epoch 11, then advance to slot 1204. In a separate case, the same signed packets arrive from a peer assigned to a different vote account. Both give that vote zero weight.

This follows [Qavvi and 0xNyk's discussion](https://github.com/solana-foundation/solana-improvement-documents/pull/772#issuecomment-7931411117). The [merged draft at 22a89cb](https://github.com/solana-foundation/solana-improvement-documents/blob/22a89cbdb526db9f08ec05e5cc3f813ade5e5568/proposals/0772-post-quantum-consensus-safety.md#conformance) uses a 44-byte datagram header. A verifier resolves the authenticated peer's identity in the epoch of the vote slot. No vote account is present in the datagram.

## Reproduce the comparison

Run from the root of this repository with Node.js 24, Git and Rust installed. The setup fetches pinned dependencies and puts [Qavvi's adapter](qavvi_peer.rs) in a temporary checkout of [0xNyk's Rust verifier](https://github.com/0xNyk/simd-0772-verifier/tree/ec45f9b6b1d9b7ea670bc88217e86e234e1f1847). It leaves the Rust library and lockfile unchanged.

```sh
npm ci --ignore-scripts --no-audit --no-fund
vectors=tests/fixtures/simd0772
work=$(mktemp -d)
git clone --quiet https://github.com/0xNyk/simd-0772-verifier.git "$work/rust"
git -C "$work/rust" checkout --detach ec45f9b6b1d9b7ea670bc88217e86e234e1f1847
mkdir -p "$work/rust/examples"
cp "$vectors/peer/qavvi_peer.rs" "$work/rust/examples/"
cargo fetch --locked --manifest-path "$work/rust/Cargo.toml"
```

Replay offline in the same shell. Each verifier receives the votes and epoch records without the expected answers. The checker compares each observed trace with the [fixed expectations](cases.json).

```sh
node "$vectors/compare.mjs" --peer input > "$work/input.json"
node "$vectors/compare.mjs" --peer replay > "$work/js.json"
cargo run --locked --offline --manifest-path "$work/rust/Cargo.toml" \
  --example qavvi_peer < "$work/input.json" > "$work/rust.json"
node "$vectors/compare.mjs" --peer check < "$work/js.json"
node "$vectors/compare.mjs" --peer check < "$work/rust.json"
```

Both checks should print `Matched 10 case(s), 19 step(s) at 22a89cb.` For a single case append the same case name, such as `split-vote-and-retransmit`, to each Node command. Use `--peer expected` to inspect the reference trace. The [CI job](../../../../.github/workflows/ci.yml) runs both clients.

## What the cases measure

The original [seven cases](../README.md) retain their signed messages, keys, stake, order and expected outcomes. [These inputs](inputs.json) contain three packets per vote, measuring 1,124, 1,124 and 304 bytes. The ten cases cover 53 packet arrivals, including repeats. The old vectors remain available without `--peer`.

Each `records[epoch]` row gives a vote account alias, a public key alias and stake. The test assumes those records and the `peers[epoch]` mapping from account aliases to base58 identities are trusted. The first listed epoch activates the verifier. Epoch N covers slots 100N through 100N + 99. Each step selects a packet set with `vote`. Keep state across steps within a case.

* A step with only `vote` delivers all three datagrams in order from `votes[vote].identity`.
* A step with `arrivals` delivers only the listed packets, in order. Each entry pairs a zero-based `packet` index with a base58 peer `identity`. Report `pending` as the number of incomplete votes still buffered and `unknownPeers` as the number of packets dropped for an unknown identity in that step.

The eighth case, `peer-reassigned-to-different-voter`, uses the same signed packets as `rotation-at-threshold`. The peer represents A at the vote slot but represents B in the next epoch. Both accounts are eligible in both epochs. Only B's key validates the vote. The [positive control](../../../simd0772-peer.test.mjs) changes just the peer assignment and recovers 60 of 100 stake in each tally.

In `split-vote-and-retransmit`, B sends packets 2 and 0, A sends packet 1 and B repeats packet 2. Both partial votes stay separate. Only B's own packet 1 brings the tally to 60 of 100. Completing A's copy with B's signature and repeating B's full vote add zero stake.

In `unknown-peer-at-epoch-gap`, a peer admitted in epoch 10 sends the final packet of a vote from epoch 11. That peer is absent from the epoch 11 map. Slot 1050 stays reportable and epoch 11 remains missing until the same bytes arrive from B. The verifier can then report slot 1204.

Compare the two signed and total stake pairs, direct quorum, highest reportable slot and earliest blocking epoch at every step. The Rust library makes the proof and continuity decisions. On rejection it returns only the first failed threshold, so the adapter also computes both stake pairs using the library's signature verifier and counting each common voter once.

## Vary the packet order and sender

Use the same checkout to test all six delivery orders and all 27 ways to assign three packets to A, B or an unknown peer. The [checker](packet-orders.mjs) runs JavaScript and checks both clients against the expected results for each delivery and retry.

```sh
node "$vectors/peer/packet-orders.mjs" input > "$work/orders.json"
cargo run --locked --offline --manifest-path "$work/rust/Cargo.toml" \
  --example qavvi_peer < "$work/orders.json" > "$work/observed.json"
node "$vectors/peer/packet-orders.mjs" check < "$work/observed.json"
```

Only six of the 162 first attempts reach quorum. After a full retry from B, every case counts B exactly once. The clients agree on stake and reporting in all 324 steps. They handle one detail differently. In 48 schedules B already sent packet 2, so the retry completes before the final packet. JavaScript ignores the leftover repeats. The pinned Rust library buffers them as a new partial vote. The checker allows that one extra partial only in those schedules.

## Repeat a packet with room for one incomplete vote

Can a repeat delay reporting? The [seven-step replay](pending-limit.mjs) reuses B's signed packets and epoch-specific identities from `late-proof-across-rotation`. It sets `maxPending` to 1 for this case only. JavaScript limits incomplete votes globally and remembers the last completed vote. The pinned Rust verifier limits incomplete votes per vote account. All packets here belong to B.

```sh
node "$vectors/peer/pending-limit.mjs" input > "$work/limit.json"
cargo run --locked --offline --manifest-path "$work/rust/Cargo.toml" \
  --example qavvi_peer < "$work/limit.json" > "$work/limit-observed.json"
node "$vectors/peer/pending-limit.mjs" check < "$work/limit-observed.json"
```

The checker runs JavaScript and compares each client's entire trace with its own [fixed expectations](pending-limit.json). Each step lists packet indices in delivery order. The Rust adapter counts packets refused with `BufferFull` in that step as `refused`.

| Step | Epoch | Packets | JavaScript pending | Rust pending | Rust refused | JavaScript slot | Rust slot |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 10 | 0, 1, 2 | 0 | 0 | 0 | 1050 | 1050 |
| 2 | 12 | 0, 1, 2 | 0 | 0 | 0 | 1050 | 1050 |
| 3 | 12 | 2 | 0 | 1 | 0 | 1050 | 1050 |
| 4 | 11 | 0, 1 | 1 | 1 | 2 | 1050 | 1050 |
| 5 | 12 | 0, 1 | 1 | 0 | 0 | 1050 | 1050 |
| 6 | 11 | 2 | 0 | 1 | 0 | 1204 | 1050 |
| 7 | 11 | 0, 1 | 0 | 0 | 0 | 1204 | 1204 |

At step 3 JavaScript ignores the repeat. Rust buffers it and refuses both packets for the older slot at step 4. Completing the repeated vote at step 5 frees B's buffer without adding stake. At step 6 JavaScript fills the epoch 11 gap while Rust still needs packets 0 and 1. Resending them at step 7 closes the gap. Both finish with empty buffers and count B once, with 65 of 100 current stake and 63 of 100 next stake for the epoch 11 vote.

These fixtures are synthetic. They exercise the vote format, key selection, stake thresholds, retransmission and reporting order. They assume authenticated transport and validator records. They establish no network activation, transaction inclusion, payment or live finality.
