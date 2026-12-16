# Enroll a Capsule worker on Phala Cloud

Run the enrollment tool on an independent workstation with a reviewed checkout of this repository. It requires macOS or Linux, Node 24.22.1 or newer and the locked development dependencies. The worker never receives the wallet's private key. The first boot only serves measurement evidence. The second boot generates a signing key after checking the approved release.

## 1. Approve the release

Review the [guest build](../deploy/capsule-tdx/README.md) and its [artifact digests](../deploy/capsule-tdx/artifact-pins.json). Run `npm ci --ignore-scripts` and `node deploy/capsule-tdx/check-release.mjs`. Build in a private directory outside source control. Keep the generated `compose.yml` exactly as built. Check that the public worker archive matches the reviewed digest before deploying. Use an absolute path for `$release` throughout these commands.

This version supports **one profile**. Run a dedicated Intel TDX lite CPU instance on Phala Cloud, `tdx.small` with 1 vCPU and 2 GiB RAM, production `dstack-0.6.7`, Phala KMS root epoch 1, encrypted ZFS, secure time and no GPUs. Review the [OS release](https://github.com/Dstack-TEE/dstack/releases/tag/mkosi-os-v0.6.7), [Phala KMS certificate key](https://cloud.phala.com/reference-values/kms/phala) and [measurement definitions](https://cloud.phala.com/reference-values/measurements) independently. Changes to these anchors require review and a new build of the verifier.

## 2. Launch the enrollment guest

Generate a private bearer and the first [encrypted environment](https://docs.phala.com/phala-cloud/cvm/set-secure-environment-variables) file without printing credentials. Use a fresh directory for every release.

```sh
umask 077
node --input-type=module - "$release" <<'JS'
import { randomBytes, createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
const secret = randomBytes(32).toString("hex")
const save = (name, value) => writeFileSync(join(process.argv[2], name), value, {flag: "wx", mode: 0o600})
save("bearer.txt", secret)
save("enrollment.env", "QAVVI_TDX_MEASUREMENTS=unconfigured\nQAVVI_TDX_BEARER_HASH=" + createHash("sha256").update(secret).digest("hex") + "\n")
JS
```

Creating a CVM incurs [compute and storage charges](https://cloud.phala.com/about/pricing). Check the offering, availability and cost first. A stopped machine retains billable storage until deleted. Use an approved workspace, the [official CLI](https://docs.phala.com/phala-cloud/phala-cloud-cli/deploy) and a clean working directory without other Phala projects. Only permit HTTPS traffic to the application's port 8787. Do not provide a root password, SSH key, registry login or pre-launch script.

```sh
mkdir "$release/launcher"
cat > "$release/launcher/phala.toml" <<'TOML'
[port_policy]
restrict_mode = true
ports = [{port = 8787}]
TOML
(
cd "$release/launcher" || exit 1
phala deploy --name qavvi-capsules --runner docker-compose --gateway --compose "$release/compose.yml" \
  --confirm-close 8090 --platform dstack-tdx \
  --instance-type tdx.small --disk-size 20G --fs zfs --image dstack-0.6.7 \
  --kms phala --secure-time --no-dev-os --no-pre-launch-script \
  --no-public-logs --no-public-sysinfo --env "$release/enrollment.env" --wait
)
```

The [port policy](https://docs.phala.com/phala-cloud/networking/gateway-port-policy) keeps SSH and the guest agent off the gateway. This also disables dashboard access to guest logs and guest attestation. Use the authenticated enrollment endpoint for evidence.

Create `$release/launch.json` from the authenticated [deployment record](https://docs.phala.com/api-reference/cvms/get-cvm-details), independent of the guest. Wait for the instance to finish starting. Keep the full response private because it can include credentials for logs.

* Select the instance-specific HTTPS origin for port 8787 from `endpoints[].instance`. Verify the hostname against the workspace and gateway domain before sending the bearer. Omit the path and trailing slash.
* Copy `app_id` and `instance_id` into their respective fields and strip any ID prefix. Keep the VM UUID separate for administrative commands.
* Use `compose_hash` for the SHA-256 of the exact raw [app compose](https://docs.phala.com/api-reference/cvms/get-raw-compose-file), which wraps Docker Compose and launch settings. The local YAML has its own digest. Reformatting the JSON or adding a terminal newline also changes the digest.
* Confirm the app epoch independently. The example assumes epoch 0 for a fresh app. The KMS root epoch is a separate value.

```json
{
  "url": "https://<authorized-guest-host>",
  "appId": "<40 lowercase hex characters>",
  "instanceId": "<40 lowercase hex characters>",
  "composeHash": "<64 lowercase hex characters>",
  "appEpoch": 0
}
```

For manifest v3 the verifier reconstructs [MR_CONFIG_ID](https://github.com/Dstack-TEE/dstack/blob/v0.6.7/dstack/dstack-types/src/mr_config.rs) from the approved app and instance IDs, compose hash, KMS identity and empty list of initialization scripts. An optional `mrConfigId` (96 lowercase hex characters) must also match. The older v2 profile allows a zero or v1 configuration ID unless you supply an exact ID. Never enroll from a measurement list supplied by the worker.

Keep guest swap disabled. Enrollment refuses nonzero swap so the worker’s temporary signing key stays in memory.

## 3. Verify the measurements

```sh
node deploy/capsule-tdx/enroll.mjs "$release/launch.json"
```

The tool authenticates to the enrollment endpoint, challenges the guest with 64 random bytes and verifies a domain-separated SHA-512 digest in REPORTDATA. It checks the exact reviewed Docker Compose file and launch settings, regenerates RTMR3 with the approved IDs, app epoch, OS, KMS and storage events, then checks Intel DCAP signatures and revocation data at the workstation's current time. It rejects debug guests, stale evidence, unexpected release settings and any platform status other than `UpToDate`.

The [Dstack WASM verifier](https://github.com/Dstack-TEE/dstack/tree/next/sdk/verifier-wasm) reconstructs MRTD and RTMR0 to RTMR2 from the measured release and VM shape. The published OS archive contains both single-pass and two-pass firmware measurements in `measurement.tdx.cbor`. Only the value verified for this boot enters `measurements.json`. Any error stops enrollment. An existing file will not be overwritten. No step relies on an attestation verdict from the remote host.

## 4. Boot review mode and pin the signing identity

Replace the encrypted values on the **same** instance. Keep the exact original Docker Compose, app ID, instance ID, environment names, order and all launch settings unchanged. A new measurement requires a new enrollment. Set `CVM_ID` to the original authenticated deployment ID before the update. Use `phala envs update` for this step. A second `phala deploy` can pick up a different Compose file from the working directory.

```sh
node --input-type=module - "$release" <<'JS'
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const file = name => join(process.argv[2], name)
const pins = readFileSync(file("measurements.json")).toString("base64")
const env = readFileSync(file("enrollment.env"), "utf8").replace("=unconfigured\n", "=" + pins + "\n")
writeFileSync(file("review.env"), env, {flag: "wx", mode: 0o600})
JS
(
cd "$release/launcher" || exit 1
phala envs update "${CVM_ID:?Require the approved CVM ID}" --env "$release/review.env"
)
```

Wait for the update to complete in the Phala console. The CLI can return before the new guest is running. Check the authenticated deployment record again. Stop if the app ID, instance ID or raw app compose hash differs from `launch.json`. If the guest fails to start, investigate the measured release. Never disable the hardware check to restore availability.

Follow the [devnet wallet guide](capsule-devnet.md) to create a fresh wallet session. For an operator testing the worker directly, set `QAVVI_DEVNET_DIR` to that private wallet directory and prepare the authenticated endpoint and pin file.

```sh
node --input-type=module - "$release" "$QAVVI_DEVNET_DIR" <<'JS'
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const load = name => readFileSync(join(process.argv[2], name), "utf8")
const save = (name, value) => writeFileSync(join(process.argv[3], name), value, {flag: "wx", mode: 0o600})
const endpoint = JSON.parse(load("launch.json")).url + "/capsules"
save("release.json", JSON.stringify({endpoint, measurements: JSON.parse(load("measurements.json"))}))
save("token.txt", load("bearer.txt"))
JS
node cli/capsule-devnet.mjs enroll --wallet-policy
node cli/capsule-devnet.mjs probe --wallet-policy
```

Enrollment verifies a fresh quote binding the worker's ephemeral identity and keys before saving the fingerprint. The probe tests the encrypted review without signing. Submit only after wallet approval and verify finalization as described in the guide. Every worker restart rotates its signing identity and requires independent re-enrollment. Keep the bearer server-side and distribute approved measurements and fingerprints through an authenticated channel independent of the review endpoint.

Attestation checks the specific code and hardware. It depends on a trusted client, software review and Intel's trust chain. It provides no protection against a compromised wallet or details that become public on Solana after broadcast.
