# Approve a Solana authority lock

Require two maintainers to approve the exact set of Solana accounts, authorities and deployed program hashes that a release will accept. Each maintainer signs the same short statement with a separate ML-DSA-65 key. The release job can verify their signatures offline, then compare the approved [authority lock](authority-lock.md) with a fresh RPC observation.

These are application release approvals. They grant no Solana permissions, move no funds and establish neither the accuracy of an RPC response nor network consensus. The SDK accepts public keys and signatures only. Keep private keys in your separate signing systems.

For command-line verification, see [file checks and protected policy pins](authority-checks.md). The code below uses the [Capsules SDK](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/README.md#install-the-solana-sdk). The matching import in this repository is `qavvi-agent-kit/solana/authority-approval`.

## Choose who can approve

1. Generate the lock with `createAuthorityLock`. Have reviewers confirm the accounts, roles, code hashes and slot against trusted sources before accepting its SHA-256 digest. Keep the exact UTF-8 bytes, including the final line feed.
2. Register the approvers' raw ML-DSA-65 public keys through a channel you control. Choose a required count, for example two of three. Distinct keys only represent independent approvals if different people or systems control them.
3. Choose an application identifier specific to the release environment. Set a positive minimum sequence number in protected configuration. Advance the sequence on each release.
4. Protect the policy outside the change being tested. For the CLI, store the SHA-256 of the exact reviewed policy file separately. Anyone who can replace the trust settings can change which approvals pass.

## Request and collect signatures

Supply the release metadata to each signer. Every signer should independently review the lock and reproduce the signing bytes. Never sign an opaque request supplied by a release candidate without checking the decoded statement.

```js
import {
  authorityApprovalBytes,
  assembleAuthorityApproval,
} from "@qavvi/capsules/authority-approval";

export function prepareRelease(lockText, reviewedSha256, sequence) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const metadata = {
    sha256: reviewedSha256,
    genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    applicationId: "merchant.checkout/mainnet",
    sequence,
    issuedAt,
    expiresAt: issuedAt + 3600,
  };
  return { metadata, bytes: authorityApprovalBytes(lockText, metadata) };
}

export function packageRelease(lockText, metadata, signerResponses) {
  // Each response has exactly { publicKeyBase64, signatureBase64 }.
  return assembleAuthorityApproval(lockText, metadata, signerResponses);
}
```

The coordinator creates the metadata once. Signers reuse the same timestamps. Sign the returned bytes using pure ML-DSA-65 with an empty context. Do not prehash them or sign a base64 rendering. The assembly helper checks every supplied signature, sorts the records by key ID and returns a detached JSON string. Save the string unchanged. Assembly checks that signatures match the supplied keys. The separate verification policy determines which keys have approval rights.

## Enforce both checks

The verifier needs an independently trusted policy and an accurate clock. This example reads the approved account list from the same immutable lock text used for signature verification. It requires the observed authorities to match before returning.

```js
import {
  parseAuthorityApprovalPolicy,
  verifyAuthorityApproval,
} from "@qavvi/capsules/authority-approval";
import { readAuthorityLock } from "@qavvi/capsules/authority-lock";

export async function checkRelease(lockText, approvalText, policyText, trustedPolicySha256, rpc) {
  const policy = parseAuthorityApprovalPolicy(policyText, {
    sha256: trustedPolicySha256,
    genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  });
  const result = verifyAuthorityApproval(lockText, approvalText, policy);
  const { check } = await readAuthorityLock(lockText, {
    sha256: result.sha256,
    genesisHash: result.genesisHash,
    rpc,
  });
  if (!check.matched) throw new Error("Review changed or incomplete authorities.");
  const now = Math.floor(Date.now() / 1000);
  if (now < result.issuedAt || now >= result.expiresAt) throw new Error("Renew the approval.");
  return {
    sequence: result.sequence,
    approvers: result.signers,
    slot: check.slot,
  };
}
```

For offline observation checks, use `checkAuthorityLock` with previously collected snapshots. A saved observation cannot establish the current chain state.

The policy file is limited to 32 KiB. Serialize exactly these fields in the order below with `JSON.stringify(policy, null, 2) + "\n"`. Pin the SHA-256 of this UTF-8 file separately. The `sha256` inside the file covers the lock.

| Policy field | Required value |
| --- | --- |
| `sha256` | Lowercase SHA-256 hex digest of the reviewed lock file |
| `genesisHash` | Expected Solana mainnet or devnet genesis hash |
| `applicationId` | 1 to 96 lowercase ASCII letters or digits, with single separators from `.`, `_`, `/` or `-` between segments |
| `publicKeys` | 1 to 10 distinct raw ML-DSA-65 public keys, each 1,952 bytes encoded in standard padded base64 |
| `threshold` | Positive integer at most the number of configured keys |
| `minSequence` | Smallest acceptable positive sequence number |

For controlled SDK tests, a policy object passed directly to `verifyAuthorityApproval` can supply `now` in Unix seconds. Omit it in production. The policy file parser rejects this field even when the file checksum matches. Require success from both checks and stop on any error. Every supplied signature must be trusted and valid, even when the threshold is lower than the number provided.

On success, `verified` is true, `signers` contains the sorted lowercase SHA-256 hex digests of the **raw public key bytes**, and `consensusVerified` is false. The result also includes the algorithm, purpose, threshold and signed metadata. No public keys or signatures appear in the result.

## Freshness and revocation

- All integer fields must be positive safe integers. Times are Unix seconds up to 253402300799. The approval is valid starting at `issuedAt` and ends just before `expiresAt`, at most 31 days after issue.
- Verification is stateless. A still-valid approval can be presented again at the same sequence. If approvals must be single use, atomically advance your protected sequence floor after acceptance. For release rollbacks, review and approve the previous lock under a new sequence.
- Removing a key from the protected policy invalidates envelopes containing that key. Replace any affected approval and rotate the protected policy pin. Recheck close to deployment if the job waits for another step.

## Wire format

The signed message is the UTF-8 encoding of compact `JSON.stringify` output plus one LF. The fields appear in the following order.

```js
const statement = {
  format: "qavvi.authority-approval.v1",
  algorithm: "ML-DSA-65",
  purpose: "approve-solana-authority-lock",
  sha256,
  genesisHash,
  applicationId,
  sequence,
  issuedAt,
  expiresAt,
};
```

The detached file is `JSON.stringify({ statement, signatures }, null, 2) + "\n"`. Each signature record contains `keyId` followed by `signatureBase64`. The key ID is the digest described above. Records are ordered by ascending key ID. Each signature is 3,309 raw bytes in standard base64. The verifier uses [Noble's ML-DSA implementation](https://github.com/paulmillr/noble-post-quantum) of [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final).

The verifier caps the detached file at 64 KiB and the lock at 128 KiB. It rejects unknown fields, duplicate or reordered records, alternate serializations and malformed keys or signatures. It attempts at most ten signature checks, with one configured key per record. Bound file reads before loading untrusted input into memory.
