# Require signed authority changes in CI

Use a signed lock to decide which program bytes and token controls your application accepts. The ML-DSA-65 signatures represent your reviewers’ approval of the lock. A fresh RPC read answers a separate question about current account state. Neither result proves Solana consensus.

Run these commands from the project where you installed the [Capsules SDK](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/README.md#install-the-solana-sdk). In the Agent Kit checkout use `node cli/authorities.mjs` in place of `npx --no-install qavvi-authorities`.

## Set the trust policy

Follow [the approval guide](authority-approval.md) to produce an exact lock file and its detached approvals. Independently enroll the public keys and choose a threshold. Keep key custody and policy administration separate from pull request authors.

In a trusted setup process, serialize these six fields in this order. The CLI expects two spaces of indentation and a single final line feed. It rejects duplicate keys, unexpected fields and supplied clocks.

```js
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

export function savePolicy({ sha256, genesisHash, applicationId, publicKeys, threshold, minSequence }) {
  const text = JSON.stringify(
    { sha256, genesisHash, applicationId, publicKeys, threshold, minSequence },
    null, 2,
  ) + "\n";
  writeFileSync("policy.json", text, { flag: "wx" });
  return createHash("sha256").update(text).digest("hex");
}
```

The `sha256` field pins the lock itself. The value returned by `savePolicy` pins the whole policy, including the lock digest and your designated signers. Review that policy and set the returned digest as `APPROVED_POLICY_SHA256` in protected CI configuration. Never recompute this trusted value from the candidate files inside the deployment job. Protect both the workflow and the code that runs the check.

## Verify approvals offline

```sh
npx --no-install qavvi-authorities verify-approval authorities.lock.json \
  --approval approvals.json --policy policy.json \
  --policy-sha256 "$APPROVED_POLICY_SHA256"
```

This checks the approved lock, application, network, release sequence, quorum and time window. It returns public key fingerprints and release metadata. It makes no account reads.

## Compare accounts before deploying

```sh
npx --no-install qavvi-authorities check authorities.lock.json \
  --approval approvals.json --policy policy.json \
  --policy-sha256 "$APPROVED_POLICY_SHA256" --live --save accounts.json
```

Choose a fresh output file for every capture. Keep it outside your source tree. If the [GitHub Action](https://github.com/qavvi/solana-readiness-action/tree/47ff0806d7f81f5e7d8308d3c0c35d07f0fc352f/authorities) uses the protected variable `QAVVI_AUTHORITY_POLICY_SHA256`, run `export APPROVED_POLICY_SHA256="$QAVVI_AUTHORITY_POLICY_SHA256"` in the same trusted shell first.

The command verifies approvals before contacting RPC, compares the accounts in a single finalized snapshot and checks the approval expiry again. Pin a recent minimum slot with `--min-slot` when freshness matters. Replace the entire `--live --save accounts.json` argument group with `--record accounts.json` to reproduce a captured observation. Reading an archive and saving a new one are mutually exclusive. A stored observation can match even if the deployment changed later.

Exit 0 means the requested checks passed. Exit 2 means invalid input, an unacceptable approval or unavailable evidence. Exit 3 means a changed or incompletely understood account. Stop deployment on either nonzero result. Investigate the change before issuing a new approval. Advance the protected minimum sequence and replace the protected policy digest whenever the approved release changes.
