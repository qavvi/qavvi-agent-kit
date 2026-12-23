# Check who can change a Solana app

A token can have no mint authority while the program that handles it still has an upgrade authority. Track both in one file. Review that file once, store its checksum separately and check it before a release. A change to an upgrade key or to the deployed program bytes then stops the check.

The [authority reader](authorities.md) works on public data. It never needs a wallet, signing key or transaction. The commands below use the [Capsules SDK](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/README.md#install-the-solana-sdk). In the Agent Kit checkout use `node cli/authorities.mjs` in place of `npx --no-install qavvi-authorities`.

## Scan the live accounts

Use Node 22.13 or newer in your application directory. Choose fresh output filenames. The example follows the Qavvi mint and its Token-2022 program on mainnet. Choose addresses from your own trusted deployment configuration.

```sh
mint=F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump
program=TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb
npx --no-install qavvi-authorities scan "$mint" "$program" --save accounts.json &&
  npx --no-install qavvi-authorities inspect "$mint" "$program" --record accounts.json &&
  npx --no-install qavvi-authorities lock "$mint" "$program" --record accounts.json --out authorities.lock.json
```

The reader pins the network genesis and requests the accounts and their possible ProgramData addresses together in a single finalized RPC call. The records share a slot. A custom private HTTPS endpoint can be configured through `QAVVI_AUTHORITY_RPC_URL`. Never commit its value. Use `--devnet` only for a separate devnet baseline.

Before trusting the lock, check the public addresses, all roles, multisig signers and any deployed code hashes against independently trusted sources. In particular:

- An unset role appears as `null`. A pointer to a metadata account is a reference, distinct from the authority to change the pointer.
- The code hash covers the entire ProgramData code allocation, including padding. A change to the deployment slot also counts, even if the program bytes match.
- Supply changes, metadata contents and fee amounts are outside the authority comparison. A role can remain the same while its holder changes how it uses that power.
- Include each dependency you want to check. Neither a multisig's members nor the underlying program of a PDA can be inferred from a public key alone. Include an SPL multisig account explicitly to check its threshold and signer positions.

## Stop a release on changes

Save the printed `sha256` in a protected deployment variable such as `AUTHORITY_SHA256`, separate from the pull request. Pin the exact bytes, including the final newline. Do not calculate the trusted digest from a candidate lock on the same run.

```sh
npx --no-install qavvi-authorities check authorities.lock.json \
  --sha256 "$AUTHORITY_SHA256" --live --save latest.json
```

Check the exit code before continuing. On drift, inspect the changed fields and confirm the upgrade with the team. Review and pin a new lock only after approval. Reproduce the comparison offline with the same digest and `--record latest.json` instead of `--live --save latest.json`. Reusing a saved file cannot tell you whether the chain has changed since that observation.

| Exit | Meaning |
| --- | --- |
| 0 | Complete inventory, or all pinned fields matched on a check |
| 2 | Invalid input, bad pin, missing account, stale slot or unavailable evidence |
| 3 | Changed fields or incomplete coverage |

The CLI accepts up to ten different accounts in order, 4 MiB of raw JSON in one file and a 128 KiB lock. Split larger sets and review each slot separately. Unknown mint extensions prevent lock creation. A new unsupported extension prevents a match. Use `--min-slot N` to enforce a trusted lower bound in addition to the baseline slot. Output files must be new.

## Integrate the check

These imports use the standalone SDK. In this repository, the corresponding paths are `qavvi-agent-kit/solana/authorities` and `qavvi-agent-kit/solana/authority-lock`.

```js
import { readFile } from "node:fs/promises";
import { authorityRpc } from "@qavvi/capsules/authorities";
import { readAuthorityLock } from "@qavvi/capsules/authority-lock";

const text = await readFile("authorities.lock.json", "utf8");
const { check } = await readAuthorityLock(text, {
  sha256: process.env.AUTHORITY_SHA256,
  rpc: authorityRpc(),
});
if (!check.matched) {
  console.error(check.changes, check.incomplete);
  throw new Error("Review the changed authorities before releasing.");
}
```

`createAuthorityLock(snapshots, {addresses})` creates a lock. `checkAuthorityLock(text, snapshots, {sha256})` runs entirely offline. Both reject mixed slots. Invalid evidence throws. Never turn an error into an allowed release.

## Trust boundary

The SHA-256 pin authenticates the chosen file relative to your copy of its digest. It does not certify the RPC, the source code, the holders of those keys, or the safety of a program. An RPC can be stale or inaccurate. Use a separate trusted endpoint for an independent read. Compare checks made before the action with the actual state again after settlement where needed. A matching observation is not an on-chain condition, a post-quantum signature or an independent proof of consensus.
