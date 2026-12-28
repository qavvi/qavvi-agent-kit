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

Both checks should print `Matched 8 case(s), 11 step(s) at 22a89cb.` For a single case append the same case name, such as `late-proof-across-rotation`, to each Node command. Use `--peer expected` to inspect the reference trace. The [CI job](../../../../.github/workflows/ci.yml) runs both clients.

## What the cases measure

The original [seven cases](../README.md) retain their signed messages, keys, stake, order and expected outcomes. [These inputs](inputs.json) contain three packets per vote, measuring 1,124, 1,124 and 304 bytes. Across eleven steps the clients process 33 packet arrivals, including repeats. The old vectors remain available without `--peer`.

Each `records[epoch]` row gives a vote account alias, a public key alias and stake. The test assumes those records and the `peers[epoch]` mapping from account aliases to base58 identities are trusted. The first listed epoch activates the verifier. Epoch N covers slots 100N through 100N + 99. Supply `votes[epoch].identity` separately for each packet in `datagrams`. Each step names the epoch whose packets arrive next. Keep state across steps within a case.

The eighth case, `peer-reassigned-to-different-voter`, uses the same signed packets as `rotation-at-threshold`. The peer represents A at the vote slot but represents B in the next epoch. Both accounts are eligible in both epochs. Only B's key validates the vote. The [positive control](../../../simd0772-peer.test.mjs) changes just the peer assignment and recovers 60 of 100 stake in each tally.

Compare the two signed and total stake pairs, direct quorum, highest reportable slot and earliest blocking epoch at every step. The Rust library makes the proof and continuity decisions. On rejection it returns only the first failed threshold, so the adapter also computes both stake pairs using the library's signature verifier and counting each common voter once.

These fixtures are synthetic. They exercise the vote format, key selection, stake thresholds, retransmission and reporting order. They assume authenticated transport and validator records. They establish no network activation, transaction inclusion, payment or live finality.
