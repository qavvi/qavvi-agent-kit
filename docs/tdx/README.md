# Verify a Qavvi Capsule review

Use Node.js 24.22.1 or later on macOS or Linux. You can check a public proof with the [Capsules SDK](https://www.npmjs.com/package/@qavvi/capsules) or a [trusted checkout of the Agent Kit](../README.md#install-the-agent-kit). Verification needs an internet connection for current Intel verification data. Your proof stays on your machine.

To check the live payment reviewer without preparing a payment, choose **Verify live hardware** on the [Qavvi homepage](https://qavvi.xyz/#capsules). Your browser sends a fresh challenge and verifies the response. Open **View evidence** to download the Intel TDX quote and approved software measurements.

<a id="verify-a-proof-from-the-homepage"></a>
## Verify a proof from the Developer Console

Open the [Developer Console review tool](https://qavvi.xyz/console?mode=review) and choose **Run live review**. Your browser prepares an unsigned 0.001 SOL transfer using public example accounts and a recent finalized mainnet blockhash. Use the Solana Explorer link to compare the blockhash with the reference block. The tool does not connect a wallet or submit a payment.

The console selects one of the two approved Intel TDX workers for each review. The worker signs its review with ML-DSA-65. Record the review ID and worker fingerprint under **Inspect evidence**. Choose **Save proof** to download the signed commitment. Checking that file alone cannot establish settlement.

### Choose the issuing worker

Match the full fingerprint you recorded with an approved release below. Use the fingerprint and measurement file together from an independently trusted copy of this guide. Never adopt a key or measurements supplied by a proof, relay or status response. If the expected worker is missing or a check fails, stop. For older proofs, use the release approved when the review ran.

**Primary worker** · [Measurements](qavvi-tdx-measurements-eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3.json) · [Recorded proof](https://qavvi.xyz/qavvi-sample-proof.json)

```sh
pin=eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3
```

**Secondary worker** · [Measurements](qavvi-tdx-measurements-34270554577c0b5d8852009e4e053ed2a8d67ef10d3b900556e9207b57493c95.json) · [Recorded proof](https://qavvi.xyz/qavvi-secondary-sample-proof.json)

```sh
pin=34270554577c0b5d8852009e4e053ed2a8d67ef10d3b900556e9207b57493c95
```

### Run the local verifier

Run the `pin` command for the issuing worker in your terminal. Use your downloaded proof or a recorded example for that worker. Change `proof` below if the file has a different name or location.

**With Capsules 0.31.0 or later**, both workers’ measurement files are in the installed package. Select the file matching the issuing worker and compare its SHA-256 digest with the independently trusted [release table](#worker-releases).

```sh
measurements="node_modules/@qavvi/capsules/docs/tdx/qavvi-tdx-measurements-$pin.json"
shasum -a 256 "$measurements"
```

If the digest matches, run the verifier.

```sh
proof="$HOME/Downloads/qavvi-hardware-proof.json"
npx --no-install qavvi-verify-capsule "$proof" --pin "$pin" --tdx "$measurements"
```

**With npm 0.30.1**, the package includes the primary measurements only. Its verifier accepts a separate file for either worker. Download the matching measurements above as raw JSON into Downloads. Keep the filename and compare the file’s SHA-256 digest with the [release table](#worker-releases).

```sh
shasum -a 256 "$HOME/Downloads/qavvi-tdx-measurements-$pin.json"
```

If the digest matches, install the SDK in a new npm project and run the verifier.

```sh
proof="$HOME/Downloads/qavvi-hardware-proof.json"
npm install --ignore-scripts --save-exact @qavvi/capsules@0.30.1 &&
  npx --no-install qavvi-verify-capsule "$proof" \
    --pin "$pin" --tdx "$HOME/Downloads/qavvi-tdx-measurements-$pin.json"
```

**With the Agent Kit**, run this from the checkout root after installing dependencies. Both workers’ measurements are in `docs/tdx/`.

```sh
proof="$HOME/Downloads/qavvi-hardware-proof.json"
node cli/verify-solana-capsule.mjs "$proof" \
  --pin "$pin" --tdx "docs/tdx/qavvi-tdx-measurements-$pin.json"
```

### Read the result

Require exit code 0, `verified: true`, `hardwareVerified: true` and scope `signed-evidence-and-tdx`. Compare `reviewId` with the ID you recorded. If you downloaded a recorded example, compare it with the corresponding ID below.

| Recorded example | Expected review ID |
| --- | --- |
| `qavvi-sample-proof.json` | `ec6bf36326c080af956a456a6d7629d89d6a114225a8ee1a8a8e2d0d69f9c0c1` |
| `qavvi-secondary-sample-proof.json` | `9c32f6bb78ff0d5471346770502fa76a4c17d02cb15d8f956b43350741424764` |

An `expired: true` result can still authenticate a historical review. The public proof shows that the verified worker signed a commitment. It cannot establish the recipient, amount, wallet approval or settlement. For a real payment, [match your private review to the finalized transfer](../mainnet-payments.md#verify-a-wallet-payment-from-the-terminal). The offline Capsule Check tool handles software proofs. Hardware proofs require current Intel verification data.

## Run a separate devnet probe

From an installed Agent Kit checkout, this command checks the primary worker. It starts a fresh review and is unnecessary for verifying a saved proof.

```sh
npm run capsules:probe
```

The [probe](../../examples/solana/hardware.mjs) uses synthetic addresses and a current Solana devnet blockhash. It verifies a fresh Intel quote and the worker's key, encrypts the unsigned message and policy, and checks the signed response on your machine. It then changes the amount by one lamport and tries to reuse the wallet challenge. The test fails if the modified message matches or the challenge can be consumed twice. There is no wallet connection or broadcast.

The probe contacts the [Qavvi relay](https://qavvi.xyz/api/solana/v1/tdx/status), Intel for verification data and the public Solana devnet RPC for chain information. If any check fails, stop. The relay's status is informational. Never replace a pinned key with a value fetched from the relay.

## Worker releases

Use these SHA-256 digests for the raw measurement files. The worker fingerprint identifies the signing key. The file digest checks the complete set of public measurements.

| Worker | SHA-256 of the measurement file |
| --- | --- |
| Primary | `08804c4c37dc54ec55698a8a617ae3ca14f48a64cb603f7b977edd83aa3c0467` |
| Secondary | `25aa7e9b73087801a232ae5bd3ba9eb47f3b7275d02610eb43eb70d483260e76` |

### Secondary worker

| Check | Reference |
| --- | --- |
| Wallet profile | `qavvi/solana-tdx-wallet-v1` |
| Worker fingerprint | `34270554577c0b5d8852009e4e053ed2a8d67ef10d3b900556e9207b57493c95` |
| Intel TDX | [Pinned measurements](qavvi-tdx-measurements-34270554577c0b5d8852009e4e053ed2a8d67ef10d3b900556e9207b57493c95.json) |
| Devnet test | [0.001 test SOL, slot 535419583](https://explorer.solana.com/tx/4mkg1kkP1jtWr3PYEfw71D6EGNH923cFKh1B6WtACtM3X8jWUZcVfjKfkwPFFj8ns8ZYTGqVAWE8Zr1UDpomSzfz?cluster=devnet) |

### Release of December 16, 2026

The SDK’s mainnet payment check and Wallet recovery flow use these primary pins.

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
