# Run the Capsule review worker on Intel TDX

This service handles encrypted Solana reviews for one pinned policy per process. The wallet keeps its own keys, verifies the evidence separately and decides whether to sign. The worker has no Solana wallet, broadcast route or RPC credential.

For the Dstack service that accepts an encrypted wallet-selected policy on each call, see [the guest build and enrollment guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/deploy/capsule-tdx/README.md).

## Prepare the measured guest

1. Follow the [TDX release guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx.md). Measure the guest, Node runtime, worker, dependencies and immutable configuration. Approve the release measurements from a separate trusted build process. Never copy them from the endpoint being checked.
2. Install the locked Agent Kit release with Node 24.22.1 or newer. Prepare the dependencies in the measured image. Run a single service identity with access to a local TDX quote service, a trusted clock and HTTPS to Intel PCS and its certificate service. Keep debug tools, extra workloads and unauthorized quote clients out of this guest.
3. Use guest-only storage sealed to the approved release. A host-readable volume would expose the signing seed even with restrictive Linux file permissions. Disable core dumps and request logging. Keep secrets out of the image, source tree, URLs, command lines and environment.
4. Prepare an absolute directory under trusted parent directories. Use a directory owned by the service user with mode `0700`. The default is `/var/lib/qavvi-capsules`. All files must be regular, owned by that user, have a single link and use mode `0600` or `0400`. The worker refuses symlinks.

Provision two files through the trusted release process, each at most 4096 bytes.

| File | Contents |
| --- | --- |
| `measurements.json` | The approved `mrTd`, `rtMr0`, `rtMr1`, `rtMr2`, `rtMr3` and any optional owner or config registers specified in the TDX guide. |
| `policy.json` | One [SOL, classic SPL or Raydium policy](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/solana-capsules.md). For devnet SOL use genesis hash `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`, the chosen public sender and recipient, and a positive decimal string for `maxLamports`. |

## Choose the local quote provider

Set the same provider for initialization and serving. Selection is explicit. An unknown value, failed quote, missing device or missing socket stops the operation. The service never tries a different provider.

* `QAVVI_WORKER_QUOTER=tsm` (default) requires the [Linux TSM interface](https://www.kernel.org/doc/Documentation/ABI/testing/configfs-tsm). Permit the service to create and remove report items in `/sys/kernel/config/tsm/report` and read and write their report attributes. It accepts only the `tdx_guest` provider.
* `QAVVI_WORKER_QUOTER=dstack` uses the local [Dstack guest agent](https://docs.phala.com/phala-cloud/attestation/get-cpu-attestation). Mount `/var/run/dstack.sock` at that same path inside the trusted worker container. Only use an Intel TDX guest providing the [v0 raw quote endpoint](https://github.com/Dstack-TEE/dstack/blob/next/sdk/js/src/client-v0.ts). The adapter requests `POST /GetQuote` with the 64-byte REPORTDATA as 128 hexadecimal characters in `report_data`. It requires a matching raw TDX quote. No simulator URL, network endpoint or alternate socket is accepted.

Dstack support covers CPU TDX evidence only. Use a release whose expected measurements cover the approved workload and pinned container image. Reject configurations that need additional evidence such as a separate vTPM or GPU report. The worker does not validate a Dstack event log or derive approved measurements from it. Never give another workload access to the guest agent socket. In a container, run the authenticated proxy in the same network namespace as the worker so it can reach loopback.

## Initialize, then serve

Run once from the Agent Kit release inside the guest as the service user. If the measured build uses the standalone SDK, substitute its installed executable `./node_modules/.bin/qavvi-capsule-worker` for `node cli/capsule-tdx-worker.mjs`. Install and pin dependencies during the build, before measuring the release.

```sh
umask 077
ulimit -c 0
export QAVVI_WORKER_DIR=/var/lib/qavvi-capsules
node cli/capsule-tdx-worker.mjs init
```

Startup requires a fresh quote with matching measurements, a non-debug guest and current Intel endorsements with `UpToDate` status. Only then does initialization generate the random identity seed in `seed.bin` and a separate 64-character lowercase hex bearer in `token.txt` without a newline. The service prints the public worker fingerprint. Initialization refuses existing credential files. If interrupted, check for partial initialization before retrying. Never overwrite an enrolled identity.

Deliver the bearer privately to the authorized backend. Keep the seed inside the guest. Record the public fingerprint through a trusted provisioning channel and pin it independently in the app and wallet alongside the approved measurements. To rotate a bearer, replace only `token.txt` through the trusted channel, update the backend and restart the service. A signing identity rotation requires explicit re-enrollment of the new fingerprint.

```sh
node cli/capsule-tdx-worker.mjs serve
```

The service checks a new boot quote before loading the credentials. It listens at `http://127.0.0.1:8787/capsules`. Set `QAVVI_WORKER_PORT` to change the port. Use an authenticated tunnel or a TLS proxy inside the same trust boundary. Forward the exact path with a single bearer header, Content-Length and JSON content type. Disable request buffering to disk, redirects, compression, caching, automatic retries and body or header logging. Keep both calls on the same process. A restart discards outstanding one-use keys.

- `POST /capsules/attest` accepts a nonce in up to 96 bytes of JSON. The worker quotes only its own signed manifest bound to this nonce.
- `POST /capsules/review` accepts the encrypted envelope in up to 16 KiB. Plain manifests and arbitrary report data have no endpoint.
- The service limits the process to 16 connections and four concurrent requests. Each route gets a burst of eight calls and recovers one call per six seconds. Apply additional client quotas at the authenticated gateway.

## Connect a trusted backend

Use an independently configured URL and the bearer from your backend secret store. Never place this bearer in a browser bundle.

```js
import { capsuleHttpTransport } from "@qavvi/capsules/http"
import { createTdxVerifier } from "@qavvi/capsules/tdx"
import { reviewSolanaTransaction } from "@qavvi/capsules"

const transport = capsuleHttpTransport({
  url: trustedWorkerUrl,
  fetch(url, init) {
    const headers = new Headers(init.headers)
    headers.set("authorization", "Bearer " + workerToken)
    return fetch(url, { ...init, headers })
  }
})
const verifyHardware = createTdxVerifier({ measurements: approvedMeasurements })
const disclosure = await reviewSolanaTransaction({
  message, challenge, workerPin, policy, transport, verifyHardware
})
```

Check the disclosure again in the [wallet integration](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-wallet.md) using its independent verifier and one-use challenge store. Reject changes to the pins, challenge, message or policy. A boot check alone never authorizes signing. Verify a full exchange from a separate client before enabling wallet use. Stop if quote generation, Intel access or verification fails.
