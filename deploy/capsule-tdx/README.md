# Capsule worker for Dstack Intel TDX

This guest accepts SOL, SPL and Raydium reviews with the wallet's policy inside the encrypted request. A wallet must authenticate the exact guest release and its fresh signed manifest before sending a request. It checks the transaction again locally before signing. The worker has no wallet, chain RPC or broadcast capability.

For a local Linux TSM service with a fixed policy, follow the [single-policy guide](../../docs/capsule-tdx-worker.md).

## Build and inspect the release

Use a clean, reviewed checkout, Python 3.9 or newer, Node 24 and npm. Run these commands from the Agent Kit root.

```sh
umask 077
release="$(mktemp -d)"
python3 deploy/capsule-tdx/build.py "$release"
node --test tests/capsule-dstack-guest.test.mjs tests/capsule-tdx-worker.test.mjs tests/capsule-tdx.test.mjs
tar -tzf "$release"/qavvi-tdx-worker-*.tgz
```

The Capsule, native Edgenet and inference builds run an isolated `npm ci --ignore-scripts` with the [guest manifest](guest/package.json) and [guest lockfile](guest/package-lock.json). These files preserve the guest dependencies from Agent Kit commit `4dbb214` across SDK updates. This includes Phala's dependency on `elliptic@6.6.1`. Review guest dependency changes separately and rebuild all three releases before updating their pins.

The build copies the allowlisted worker files and their locked runtime dependencies into a sorted, fixed-metadata tarball. It excludes the test fixtures, wallet, site, local caches and credentials. It emits the archive digest, uncompressed tar digest and Docker Compose file digest. Compression implementations can differ. Compare the uncompressed digest when auditing builds across platforms. A release always pins the exact compressed bytes.

The Node 24 CI job runs `node deploy/capsule-tdx/check-release.mjs`. It rebuilds the guest, checks all three SHA-256 digests in `artifact-pins.json` and exercises the pinned startup script with local bytes. An altered archive must fail before extraction, and a genuine archive without the required guest settings must fail before serving. Review the code and update the three digests for each intentional release change. The guest file digest is distinct from the Dstack app compose hash in the launch record.

Publish only the generated `.tgz` as `https://qavvi.xyz/sdk/<generated filename>`. Keep the private release directory separate. Compare the downloaded digest with the local build before provisioning. The measured Compose file pins the Linux AMD64 Node image by OCI digest and the guest tarball by SHA-256. Startup accepts only the exact archive from a fixed HTTPS URL, checks its size and digest before extraction, and runs the worker as UID 1000 with a read-only root, no Linux capabilities and a temporary in-memory filesystem. There is no package installer or shell command endpoint in the worker.

## Enrollment and isolation

Use the [Dstack enrollment guide](../../docs/capsule-dstack-enrollment.md) and the generated `compose.yml`. Preserve the image digest, worker digest and complete Compose file. Changing any of them requires fresh enrollment. Keep the guest dedicated to this workload, with no debug image, SSH, extra sidecars, per-request logging or host shell. Restrict [gateway traffic](https://docs.phala.com/phala-cloud/networking/gateway-port-policy) to port 8787 without PROXY headers. Do not expose the guest agent or grant another workload its socket. Use one worker instance per enrolled endpoint.

Provision exactly these [encrypted environment values](https://docs.phala.com/phala-cloud/cvm/set-secure-environment-variables) in both phases, retaining their names and order. Keep the backend bearer in the private release directory and a server-side secret store.

| Variable | Initial enrollment | Review mode |
|---|---|---|
| `QAVVI_TDX_MEASUREMENTS` | The literal `unconfigured` | Canonical base64 of the independently approved measurement JSON |
| `QAVVI_TDX_BEARER_HASH` | Lowercase SHA-256 digest of the 64 lowercase hex characters of a random 32-byte bearer | Same digest |

In enrollment mode the only endpoint is authenticated `POST /capsules/enroll`. It accepts a 64-byte random nonce encoded as 128 lowercase hex characters. The worker quotes a domain-separated hash and returns the quote, Dstack event log, VM configuration and app compose to the independent verifier. It never accepts arbitrary REPORTDATA. It has no signing key or review endpoint. Run `node deploy/capsule-tdx/enroll.mjs "$release/launch.json"` after supplying the trusted launch record and private bearer.

In review mode a fresh boot quote must pass DCAP, platform status, non-debug and measurement checks before the process generates its signing seed. The seed remains in process memory. A restart destroys outstanding one-use keys and rotates the identity. Independently verify a fresh `/capsules/attest` challenge before enrolling the replacement fingerprint. An old wallet pin must fail closed until the authorized update reaches that wallet. Keep the pins and wallet verifier independent of the Qavvi relay.

The only review routes are `POST /capsules/attest` (96 bytes maximum) and `POST /capsules/review` (24 KiB maximum). Both require the bearer, exact route, JSON content type and a content length. Never give a browser the backend bearer. A TLS-terminating gateway can see the bearer and traffic metadata. The bearer controls service access only. It cannot authorize wallet signatures or open the encrypted transaction. Timing, request size, denial of service, and transactions later published on Solana remain outside this privacy boundary.

Hardware verification depends on the enrolled software, wallet integrity, Intel's attestation chain and the guest isolation assumptions. Publish measured-release claims only after independent enrollment and a wallet test against that specific deployment.

## Separate Edgenet v2 candidate

The [native Edgenet profile](../../docs/edgenet-review.md#native-v2-candidate) has its own [candidate artifact hashes](edgenet-candidate.json). The default build and enrollment commands continue to use the original guest. The native build uses the same boot checks and relay envelope, with a dedicated factory that accepts only native Edgenet transfers. The hashes identify build artifacts. They do not establish deployment or a successful hardware review.

```sh
umask 077
release="$(mktemp -d)"
node deploy/capsule-tdx/check-release.mjs --edgenet-native
node --test tests/capsule-edgenet-native.test.mjs
python3 deploy/capsule-tdx/build.py --edgenet-native "$release"
```

For an authorized staging deployment, publish only the verified hash-named archive and follow the [enrollment guide](../../docs/capsule-dstack-enrollment.md) with a new dedicated guest, distinct application name, independent bearer and separate relay. Leave the production guest, relay and pins in place. Use the following enrollment invocation for the native guest after checking its authenticated launch record.

```sh
node deploy/capsule-tdx/enroll.mjs --edgenet-native "$release/launch.json"
```

Complete the second boot with those verified measurements. Pin the fresh worker identity using `enrollTdxWalletWorker` and an independent `createTdxVerifier` configured with those measurements. Check the native endpoint using `reviewNativeEdgenetTransfer` and `verifyNativeEdgenetTransfer` with a fresh Edgenet blockhash, an unsigned test transfer and a one-use store. The devnet transfer probe in the general enrollment guide is incompatible with the native-only guest. Publish a native endpoint or client pins only after independently verifying this deployment.
