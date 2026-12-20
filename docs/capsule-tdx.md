# Hardware attestation for Solana Capsules

A wallet can require the review worker to prove it runs inside a specific Intel TDX guest. The app verifies that proof **before sending the encrypted request**. The wallet repeats the check before signing. The worker sees the transaction during review. The signing key for the Solana wallet stays with the wallet.

This is a self-hosted integration. A production deployment needs its own measured guest, trusted build measurements and independently provisioned worker identity. The test quote comes from a public sample.

For the packaged service see [worker setup](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx-worker.md) and [the hardware-only Solana devnet test](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-devnet.md). The service supports Linux TSM and the Dstack v0 guest socket. The examples below use TSM.

## 1. Prepare the worker

Use a dedicated, non-debug Intel TDX guest with a functioning quote generation service and the [Linux TSM configfs interface](https://www.kernel.org/doc/Documentation/ABI/testing/configfs-tsm). The service process must be able to create and remove per-request report items in `/sys/kernel/config/tsm/report`. The adapter checks for `tdx_guest`, writes the 64-byte REPORTDATA to `inblob`, reads the binary quote from `outblob` and removes its own item. See [Intel's TDX runtime guide](https://cc-enabling.trustedservices.intel.com/intel-tdx-enabling-guide/07/trust_domain_at_runtime/) for the platform setup.

Configure measured boot to cover the actual worker, dependencies and immutable configuration. Verify that loading different code changes the measurements or stops boot. Measuring just the firmware leaves application code unverified. Restrict access to configfs, lock down guest administration and prevent untrusted workloads from asking the guest to quote arbitrary input. Any code in the guest with quote access could make a claim about an unrelated key.

Generate the dedicated 32-byte signing seed inside the guest and protect it across restarts, or provision it through a separate authenticated release process that verifies the guest. Keep the seed and the one-use decryption keys inside that trust boundary. Never supply a wallet secret, host-readable environment secret or a shared software-worker seed.

Add the adapter to the worker in the [Solana integration guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/solana-capsules.md). These snippets use the standalone SDK. With the Agent Kit, use `qavvi-agent-kit/solana` and `qavvi-agent-kit/solana/tdx`.

```js
import { createSolanaWorker } from "@qavvi/capsules"
import { quoteTdx } from "@qavvi/capsules/tdx"

const worker = await createSolanaWorker({ seed, policy, attest: quoteTdx })
```

Mount the standard authenticated Capsule HTTP handler. A hardware worker requires a fresh challenge. It refuses bare manifest requests. Do not publish a separate endpoint for `quoteTdx`. Limit request rates and keep the worker's one-use key state available between manifest issuance and review.

## 2. Pin the release independently

The app and wallet each need a trusted copy of the worker fingerprint and the expected measurements. Verify the release from the build process and measured boot event log and distribute pins through a separate authenticated channel. Never copy pins from an incoming quote. Reassess them on upgrades and remove compromised releases immediately.

Supply each measurement as 96 lowercase hexadecimal characters in a JSON object. The required keys are `mrTd` for initial guest contents and `rtMr0`, `rtMr1`, `rtMr2`, `rtMr3` for the four runtime measurement registers. If your release uses `mrConfigId`, `mrOwner` or `mrOwnerConfig`, pin these too. A zero RTMR pin requires the register to match exactly. It cannot vouch for a component that was never measured.

```js
import { readFileSync } from "node:fs"
import { createTdxVerifier } from "@qavvi/capsules/tdx"

const measurements = JSON.parse(readFileSync("trusted-release.json", "utf8"))
const verifyHardware = createTdxVerifier({ measurements })
```

The supplied verifier runs in Node.js, including on machines without TDX. Use it inside each trusted verification boundary. For the browser, import `createTdxVerifier` from `@qavvi/capsules/tdx/verify` and supply a `loadCollateral` function returning the Intel-signed collateral. The verifier uses the certificate chain from the quote and checks the collateral locally. Bundle the browser implementation of `buffer`. A flag sent back by the review worker cannot substitute for verification.

## 3. Require the proof throughout the call

Pass `verifyHardware` to both the app and wallet operations, with each party loading its own trusted configuration. Use a wallet-issued, single-use random challenge. The app hands the wallet the disclosure privately.

```js
import { reviewSolanaTransaction, checkBeforeSigning } from "@qavvi/capsules"

// App
const disclosure = await reviewSolanaTransaction({
  message, policy, challenge, workerPin, transport, verifyHardware
})

// Wallet, using the final message and local policy, pins and verifier
const checked = await checkBeforeSigning({
  ...disclosure, message, policy, challenge, workerPin, verifyHardware,
  connection, confirm, consume
})
```

Sign only the returned `checked.message`. Stop on every error, including network failure, expired evidence or an unsupported platform. Retrying in software would remove the hardware requirement. For public evidence checks use `verifySolanaCapsule({ capsule, workerPin, verifyHardware })`. This checks the recorded binding with current Intel collateral. Only a wallet with the private opening, original challenge and message can match that evidence to this specific handoff and enforce one-time consent.

## What the proof covers

* The client hashes its random opening and the wallet challenge into a nonce. The measured worker generates a signed manifest containing its signing identity, one-use encryption key and validity window. The quote binds a domain-separated SHA-512 digest of that nonce and the entire signed manifest to Intel TDX REPORTDATA. The worker's signed response separately binds the reviewed message and policy through the Capsule commitment.
* The verifier accepts Intel TDX v4 or v5 quotes with an embedded PCK certificate chain up to 16 KiB. It rejects debug guests, mismatched measurements and incorrect REPORTDATA. Qavvi’s [copy of Phala’s DCAP verifier](https://github.com/qavvi/qavvi-agent-kit/tree/main/vendor/dcap-qvl) checks the Intel production root, certificate chains, revocation lists, signatures, platform security level and quoting enclave identity. The adapter requires `UpToDate`.
* Every verification requires an accurate clock and HTTPS access to `api.trustedservices.intel.com` and `certificates.trustedservices.intel.com`. The verifier allows ten seconds to retrieve Intel collateral. Those requests expose connection metadata and platform identifiers such as FMSPC and certificate authority type. The request contains no transaction or opening. The quote itself can identify a platform, so consider linkability before sharing it.
* The guest can still run flawed code. Review the exact release and its key management. Intel attestation uses conventional signatures and does not make the hardware trust chain or a Solana signature post-quantum. Attestation guarantees neither an execution price nor on-chain settlement.

## Test before release

Capsules includes the JavaScript verifier from Phala 0.7.5. Qavvi replaced its browser P-256 verification call with `@noble/curves`. Node uses its native crypto module. The [source notice](https://github.com/qavvi/qavvi-agent-kit/blob/main/vendor/dcap-qvl/NOTICE) records the upstream revision, package integrity and changes. The original measured guest images have their own frozen build inputs so their published measurements remain reproducible.

Run `node --test tests/capsule-tdx.test.mjs` in the Agent Kit. The offline suite uses [Phala's recorded public sample](https://github.com/Phala-Network/dcap-qvl/tree/58d69b61ff582c7e5bcec20f28c0f4973d08a350/sample) at a historical verification time and simulates configfs. The runtime always uses current time and fetches Intel collateral.

Run the optional hardware check in the actual measured guest with Intel collateral access, configfs permissions and a trusted pin file. It generates a disposable worker key, reviews a synthetic one-lamport transfer through the encrypted protocol, verifies the quote again during inspection and rejects a new challenge. It uses no wallet, RPC or funds.

```sh
QAVVI_TDX_MEASUREMENTS=/trusted/release.json node --test tests/capsule-tdx.test.mjs
```

This check runs both parties in one process. Before deployment, use a separate trusted verifier to run a fresh review with your independently approved pins and check for `checked.hardwareVerified === true` before permitting any signature. Repeat with a changed measurement, another challenge and an unreachable collateral service. Each negative case must stop before signing. No transfer or broadcast is needed for these checks.
