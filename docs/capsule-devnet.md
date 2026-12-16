# Test a hardware-backed Capsule on Solana devnet

The test sends 0.001 devnet SOL from one dedicated local file wallet to another. You approve the transfer in your terminal. The verifier checks a finalized transaction against the original signed review. The worker never receives a wallet key.

You need Node 24.22.1 or newer on macOS or Linux, an independently approved [Intel TDX review worker](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx-worker.md) and internet access to Intel and Solana devnet. The CLI supports a single native SOL transfer with a single signer. It has no software mode, custom RPC or mainnet option. Keep demo keys separate from your normal wallet.

## 1. Create a test session

Install the [checked release](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/solana-capsules.sha256) in an empty project. In an Agent Kit checkout use `npm run capsules:devnet --` in place of `npx --no-install qavvi-capsule-devnet`.

```sh
npm install https://qavvi.xyz/sdk/qavvi-capsules-0.11.0.tgz
npx --no-install qavvi-capsule-devnet init
```

The default directory is `$HOME/.qavvi-capsule-devnet`. Set `QAVVI_DEVNET_DIR` to a new, absolute path under a trusted parent to isolate another session. Use a real local directory outside your repository and synced folders. Initialization creates a mode 0700 directory and owner-only files. Never use these wallets on mainnet.

Give the operator **only** `policy.json`. It binds the devnet genesis hash, sender, recipient and transfer ceiling. Keep both JSON keypairs on the client. Never upload the directory, wallet keys, token or submission file.

## 2. Connect and test without signing

The operator provisions your policy on the measured worker, configures TSM or Dstack and initializes the guest. Use separate trust channels to verify the worker fingerprint and approve the measurements for the measured boot and application image. A worker cannot establish trust by reporting its own measurements to you.

In the client directory, provision the operator's bearer in `token.txt` and the following fields in `worker.json`. Use mode 0600 or 0400 for both. Never place secrets in a command line. Replace every placeholder using your trusted release information.

```json
{
  "endpoint": "https://your-worker.example/capsules",
  "workerPin": "<64 lowercase hex characters>",
  "measurements": {
    "mrTd": "<96 lowercase hex characters>",
    "rtMr0": "<96 lowercase hex characters>",
    "rtMr1": "<96 lowercase hex characters>",
    "rtMr2": "<96 lowercase hex characters>",
    "rtMr3": "<96 lowercase hex characters>"
  }
}
```

Use HTTPS or an authenticated tunnel terminating on literal loopback. Add optional identity registers when your approved release uses them. A TLS proxy can see the bearer and connection metadata.

```sh
npx --no-install qavvi-capsule-devnet probe
```

The probe obtains a real devnet blockhash, checks a fresh challenge-bound quote with Intel collateral, sends the encrypted review, verifies the worker's response and consumes the challenge. It never opens a wallet key file or submits a transaction. A different worker, changed measurement, replayed manifest, software response or unreachable verifier stops the flow.

## 3. Make one transfer

Fund the public **sender** with a small amount of [devnet SOL](https://solana.com/developers/cookbook/development/airdrops-and-faucets). 0.01 devnet SOL covers the test under the configured limits. The wallet checks its balance and current rent requirements.

```sh
npx --no-install qavvi-capsule-devnet submit
```

This creates a fresh review. Check the accounts, amount and fee ceiling. Type `SEND DEVNET` only if they match your intent. Approval allows the CLI to send the message to the official RPC to check the fee and simulate the unsigned transaction. The fee must be positive and at most 10,000 lamports.

The client checks the wallet signature and exact message, verifies the hardware evidence again, and saves `submission.json` before one submission with preflight. It refuses another submission in that directory. Once signed, a transaction can remain valid beyond the Capsule deadline. Keep the file private. It contains readable review details and a signature that can reconstruct the signed transaction.

## 4. Check finality

If a response is lost or finality is pending, keep the reservation and run the read-only check. Do not delete the file or retry the transfer.

```sh
npx --no-install qavvi-capsule-devnet verify
```

The CLI requires hardware evidence even for an archived record. The equivalent read-only SDK API also supports software reviews when hardware is not required.

```js
import { verifyDevnetSettlement } from "@qavvi/capsules/settlement"
import { createTdxVerifier } from "@qavvi/capsules/tdx"

const result = await verifyDevnetSettlement({
  signature, review, workerPin: trustedFingerprint,
  verifyHardware: createTdxVerifier({ measurements: approvedMeasurements })
})
```

The verifier checks the wallet signature locally before querying the public transaction ID. It requests [finalized transaction bytes](https://solana.com/docs/rpc/http/gettransaction), checks execution success, matches the exact signed bytes, and reconciles both account changes with the transfer and network fee. The result includes `signature`, `slot`, `fee` in lamports and `hardwareVerified`. A missing record raises `QAVVI_NOT_FINALIZED`. The RPC is trusted for finality and balances. The Solana transaction is public. This check never signs or broadcasts.
