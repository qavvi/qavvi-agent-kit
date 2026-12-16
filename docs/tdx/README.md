# Verify a Qavvi Capsule review

Use a trusted checkout of the Agent Kit, Node 24.22.1 or later, and macOS or Linux. From the repository root run

```sh
npm ci --ignore-scripts
npm run capsules:probe
```

The [probe](../../examples/solana/hardware.mjs) uses synthetic addresses and a current Solana devnet blockhash. It verifies a fresh Intel quote and the worker's key, encrypts the unsigned message and policy, and checks the signed response on your machine. It then changes the amount by one lamport and tries to reuse the wallet challenge. The test fails if the modified message matches or the challenge can be consumed twice. There is no wallet connection or broadcast.

The probe contacts the [Qavvi relay](https://qavvi.xyz/api/solana/v1/tdx/status), Intel for verification data and the public Solana devnet RPC for chain information. If any check fails, stop. The relay's status is informational. Never replace a pinned key with a value fetched from the relay.

## Release of December 16, 2026

| Check | Reference |
| --- | --- |
| Wallet profile | `qavvi/solana-tdx-wallet-v1` |
| Worker fingerprint | `eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3` |
| Intel TDX | [Pinned measurements](qavvi-tdx-measurements-eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3.json) |
| Guest | [Reproducible build](../../deploy/capsule-tdx/README.md) and [artifact hashes](../../deploy/capsule-tdx/artifact-pins.json) |
| Guest OS | [Dstack 0.6.7](https://github.com/Dstack-TEE/dstack/releases/tag/mkosi-os-v0.6.7), TDX lite, two-pass firmware measurement |
| Devnet test | [0.001 test SOL, slot 533694411](https://explorer.solana.com/tx/22uEL6SyDW1rtGP8dQEE6tCQ2b4gPnQw1huWaeMzks5Zn7LACkQhPb9YG4jpcJjbfFEAwcC5eLcigtQcyiAfFgEj?cluster=devnet) |

The devnet explorer confirms settlement. Verifying that a specific review matches the finalized bytes also requires the private review held by the wallet. See [settlement verification](../capsule-settlement.md) and [saving a review privately](../capsule-check.md). The worker generates a new signing key on restart. Each new identity requires [independent enrollment](../capsule-dstack-enrollment.md).

## What stays private

An independently trusted wallet verifies the measured guest before encrypting. The Qavvi relay sees the connection, timing and padded ciphertext. The measured software reads the transaction and policy inside the guest. A browser user additionally trusts the code delivered to the browser. Simulation discloses details to the RPC operator and broadcast makes the transaction public. The hardware evidence authenticates the execution environment. It cannot judge the recipient's intentions or prevent an unsafe wallet signature.
