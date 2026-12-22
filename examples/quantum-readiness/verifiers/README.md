# Three signature verifiers on Solana devnet

Qavvi passed [Solana’s Quantum Readiness Challenges](https://solana.com/quantum/readiness-challenges/u/Qavvi). These programs adapt the official starters for [Falcon Gate](https://solana.com/quantum/readiness-challenges/challenge/4), [The Heavy Key](https://solana.com/quantum/readiness-challenges/challenge/5) and [SPHINCS+ the Hard Way](https://solana.com/quantum/readiness-challenges/challenge/9). They are unaudited exercises for devnet only.

| Program | What to replay | Judge score in compute units |
| --- | --- | ---: |
| [Falcon Gate](falcon-gate/src/lib.rs) | One gate paid two recipients. Each Falcon-512 approval binds the gate, recipient, amount and a sequential nonce. The program preserves the nonce after the last payout. | 169,696 |
| [The Heavy Key](heavy-key/programs/heavy-key/src/lib.rs) | Prepare an ML-DSA-44 public key once, then check a signature against that account. The program refuses to verify while the account is incomplete. | 261,427 |
| [SPHINCS+](sphincs/src/slh.rs) | Reassemble a 7,856-byte SLH-DSA-SHA2-128s signature from three signed writes. One instruction verifies the signature against the message and public key. | 368,924 |

The first two scores use the most expensive valid run from three judge simulations. The third is normalized by the judge for hash chain length. That verification consumed 369,604 units in the recorded transaction. Whole transaction costs can differ from individual instruction scores.

## Reproduce the checks

Use the [offline replay instructions](../README.md#verify-it-yourself) to check the signatures without a wallet. The Node tests verify the builder signatures, derive the expected program accounts and independently check all three kinds of authorization with Noble. The ML-DSA replay uses a separate Qavvi test key. Solana signed its own messages during grading and those simulations did not publish the signatures on chain. The recorded judge key setup is separate from the test key setup.

The [Rust tests](sphincs/tests/kat.rs) include the starter’s known-answer vector and rejection tests across the signature, public key and message. From this directory run

```sh
cargo test --locked --tests --manifest-path sphincs/Cargo.toml
```

## Match the deployed bytes

Follow the [platform tools setup](../vault-program/README.md#reproduce-the-build) for Anza v1.59 on macOS ARM64. Set TOOLS to its absolute path and run from this directory.

```sh
set -eu
export PATH="$TOOLS/rust/bin:$TOOLS/llvm/bin:$PATH"
export CARGO_HOME="$(mktemp -d)"
CARGO_HOME="$(cd "$CARGO_HOME" && pwd -P)"
export RUSTFLAGS="--remap-path-prefix=$CARGO_HOME/registry/src/index.crates.io-1949cf8c6b5b557f=/crates"
for name in falcon-gate heavy-key sphincs; do
  (
    cd "$name"
    stem=$(printf '%s' "$name" | tr '-' '_')
    cargo build --locked --release --target sbpfv3-solana-solana
    llvm-objcopy --strip-all "target/sbpfv3-solana-solana/release/$stem.so" "target/$stem.so"
    shasum -a 256 "target/$stem.so"
  )
done
```

Compare the digests to the pinned values in [check-verifiers.ts](../src/check-verifiers.ts). From the parent directory run `bun src/check-verifiers.ts` to fetch each executable and its ProgramData together. This read-only check requires the original deployment slot, byte length, digest and upgrade authority. These three programs retain the devnet builder as their upgrade authority. They are separate from the One-Time Vault in the Q-Day Audit.

The transaction fee payer is Ed25519. The post-quantum signatures are checked by programs. The RPC supplies account state and execution results. These checks do not prove consensus finality or certify software for mainnet use.
