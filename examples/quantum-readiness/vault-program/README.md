# Qavvi One-Time Vault

A Solana devnet program based on the [Solana Quantum Readiness Challenge 3 starter](https://solana.com/quantum/readiness-challenges/challenge/3). It uses Pinocchio and the pinned `solana-winternitz` 0.3.0 verifier. The library and program are experimental and unaudited. Use only devnet assets.

## What the program does

- `prove` returns the SHA-256 digest of a 32-byte challenge nonce followed by Qavvi’s public builder address. The address identifies the challenge entry and gives the builder no payout authority.
- `open` creates the vault at the program address derived from `"vault"` and the SHA-256 digest of the 41-byte public key. It records the canonical bump, the amount in lamports, the public key and the open state. A previously funded, empty system account at this address can be initialized.
- `spend` checks ownership, account identity and state. It verifies the 849-byte signature over `SHA256("quantum-ready:vault:" || vault || recipient)`, using the raw 32-byte addresses. A successful payout transfers exactly the recorded amount and keeps the rent reserve, any surplus and the spent flag in the vault account. A top-up cannot reset that flag. Only the first valid spend can succeed.

The one-time signature authorizes the payout. A separate transaction signer pays the network fee. The amount is fixed at opening, and the signature binds the vault and recipient. Each public key must be unique across vaults, deployments and networks. Never sign twice with a one-time key, even if a transaction fails. This program can enforce a single payout per vault but cannot control how often a client signs.

## Reproduce the build

From this directory with [Anza platform tools v1.59](https://github.com/anza-xyz/platform-tools/releases/tag/v1.59) unpacked under `$TOOLS`, run the following in a clean shell. The reference build used the macOS ARM64 archive with SHA-256 `41a3910ad9409f4291816e53edf5a512e0791adc95cc38c21dc93df1f1934387`. It includes Rust 1.95.0-dev and Cargo 1.95.0.

```sh
set -eu
export PATH="$TOOLS/rust/bin:$TOOLS/llvm/bin:$PATH"
export CARGO_HOME="$(mktemp -d)"
CARGO_HOME="$(cd "$CARGO_HOME" && pwd -P)"
export RUSTFLAGS="--remap-path-prefix=$CARGO_HOME/registry/src/index.crates.io-1949cf8c6b5b557f=/crates"
cargo build --locked --release --target sbpfv3-solana-solana
llvm-objcopy --strip-all target/sbpfv3-solana-solana/release/one_time_vault.so target/one_time_vault.so
shasum -a 256 target/one_time_vault.so
```

The stripped reference binary is 10,976 bytes. Two clean builds with different source and registry paths produced the same SHA-256 hash.

```text
14e631050a7d20fee482ddac89ca8d7f10ef2b171b2c831ff3e138a82bd35f55
```

Matching the build hash reproduces the binary. To connect it to a deployment, independently compare the executable bytes in its ProgramData account and check the current upgrade authority.
