# Solana v2 transaction compatibility

Can JavaScript and Rust read the same signed transactions, verify their signatures and write them back without changing a byte?

These offline checks use **36 distinct transactions**. They require no wallet, RPC endpoint or funds. Never fund the synthetic addresses. The co-signing check reuses one of the synthetic inputs.

| Transactions | Fee payer | Other signer | Origin |
| --- | --- | --- | --- |
| 32 | ML-DSA-44 | None | Version 2 entries in the [Qavvi Edgenet benchmark](https://github.com/qavvi/qavvi-agent-kit/blob/af0fa762578b221bb4d2340feafb48826e486d71/benchmarks/edgenet-001.json) |
| 1 | ML-DSA-44 | None | [Recorded Edgenet SOL transfer](https://github.com/qavvi/qavvi-agent-kit/blob/af0fa762578b221bb4d2340feafb48826e486d71/examples/solana/edgenet-ml-dsa-transfer.json) |
| 3 | ML-DSA-44 | Ed25519 | Synthetic SOL transfers. The second signs the same message again. The third refreshes the blockhash. |

## JavaScript

Run from this directory with Node.js 24.22.1 or newer. We used Node.js 25.1.0.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

[Qavvi Capsules 0.30.1](https://www.npmjs.com/package/@qavvi/capsules/v/0.30.1) verifies the signatures. [Solana Kit 8.7.0-experimental-20261221105106](https://www.npmjs.com/package/@solana/kit/v/8.7.0-experimental-20261221105106) decodes each transaction and message, derives the typed payer address and bump, and re-encodes both. The test compares signer order, message digest and full wire bytes. Signature verification in this step comes from Capsules.

## Rust

Run from the same directory on macOS or Linux with Git and Cargo. We used Rust 1.100.1. These commands check out [Pay Kit at 5b87a39](https://github.com/solana-foundation/pay-kit/commit/5b87a390b5de94d54ad88095d99bc0cf8c600f2a) in a temporary directory and add one integration test. Cargo downloads dependencies on the first run.

```sh
paykit="$(mktemp -d)"
git init -q "$paykit"
git -C "$paykit" fetch --depth=1 https://github.com/solana-foundation/pay-kit.git 5b87a390b5de94d54ad88095d99bc0cf8c600f2a
git -C "$paykit" checkout --detach FETCH_HEAD
cp pay_kit_interop.rs "$paykit/rust/crates/kit/tests/"
export QAVVI_FIXTURES="$PWD/fixtures"
(cd "$paykit/rust" && cargo test --locked -p solana-pay-kit --features pq,server,client --test pay_kit_interop)
```

One Rust test checks all 36 inputs. Pay Kit independently verifies every required signature, compares each fee payer address with the fixture and reproduces the original bytes.

## Co-signing with an ML-DSA-44 fee payer

The existing [Pay Kit test](https://github.com/solana-foundation/pay-kit/blob/5b87a390b5de94d54ad88095d99bc0cf8c600f2a/rust/crates/kit/src/core/pq/typed_tx.rs#L264-L307) puts an Ed25519 fee payer first. [Qavvi's proposed test in #449](https://github.com/solana-foundation/pay-kit/pull/449) for [Pay Kit #446](https://github.com/solana-foundation/pay-kit/pull/446) reverses the order. The Ed25519 sender has already signed. Filling the first slot expands it from 65 to 3,734 bytes. The second signature must survive unchanged.

Continue in the same shell. The JavaScript command prints the partial transaction and final digest. The Rust command runs the companion test on Qavvi's fork.

```sh
npm run vector
git -C "$paykit" fetch --depth=1 https://github.com/qavvi/pay-kit.git 8c41bd59b751fbc96de82cb3ecd3db54b6df00c1
git -C "$paykit" checkout --detach FETCH_HEAD
(cd "$paykit/rust" && cargo test --locked -p solana-pay-kit --features pq,server,client --lib cosigns_v2_with_ml_dsa_fee_payer_before_ed25519_sender)
```

For this public fixture, both implementations use the same deterministic test seed and the fee payer's address bytes as the ML-DSA context. The 326-byte partially signed transaction becomes 3,995 bytes. Its SHA-256 digest is `27c8565950871dee79429d172b1e73cbc3a291d27bc8c3076656b18995e8c5fd`.

These checks cover [SIMD-0759 transaction encoding](https://github.com/solana-foundation/solana-improvement-documents/blob/74c50984158b8fd7271cd4af95e274aa9b0e96e7/proposals/0759-typed-transaction-signers.md) and signature verification. Settlement, consensus finality and mainnet support are outside their scope.

## Launch Guard and voting keys

From the repository root, run the packet checks against this folder's pinned experimental Solana Kit.

```sh
npm ci --ignore-scripts
npm ci --prefix tests/interop/solana-kit --ignore-scripts
node --test tests/interop/solana-kit/protocol.test.mjs
```

The local fixtures cover two purchase packets with ML-DSA-44 buyers and sellers, plus all six registration formats from [SIMD-0772](../../../docs/simd-0772.md). The check compares exact signed bytes and derives typed addresses. It does not send transactions.
