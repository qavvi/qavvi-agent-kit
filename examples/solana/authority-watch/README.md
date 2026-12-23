# Check three Solana mainnet dependencies before release

A token can have its mint authority disabled while the program handling that token can still change. This example tracks the two layers together. It also watches USDC, a separate mint on the original SPL Token program.

For a second observation before release, [compare two RPC providers](corroborate.md) against this same lock.

Keep a [local observation history](collect.md) and [check its coverage](../../../scripts/authority-replay) to detect missing batches and changes that later reverted.

The [reviewable lock](mainnet.lock.json) records these public accounts in order at finalized RPC slot **484,766,472**.

| Position | Account | What the lock records |
| --- | --- | --- |
| 1 | [$QAVVI](https://explorer.solana.com/address/F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump) | Mint, freeze, metadata pointer and metadata update authorities were all unset. Metadata was stored on the mint. |
| 2 | [USDC](https://developers.circle.com/stablecoins/usdc-contract-addresses) | The mint and freeze authorities were two distinct addresses. |
| 3 | [Token-2022 program](https://github.com/solana-program/token-2022/blob/main/interface/src/lib.rs) | An upgrade authority was present. The lock pins the ProgramData address, deployment slot and SHA-256 of all 1,382,016 allocated code bytes, including padding. |

This is an example dependency list. It excludes the executable for the original SPL Token program and any additional accounts behind the observed keys. A mint's supply can change without a change in authority. A match cannot establish the signing scheme, key custody, program safety or independent consensus finality.

## Compare a fresh observation

Run from this repository root with Node.js 22.13 or newer and installed dependencies (`npm ci --ignore-scripts`). The command checks the exact lock bytes against the published digest before it reads the network. It saves the observed accounts outside the checkout. There is no wallet, signing request or on-chain write.

```sh
lock=examples/solana/authority-watch/mainnet.lock.json
pin=5b401042f09ce5aae0e0772a766cd028f13b85ef5d84a8f2c2585eebcb0ae558
run=$(mktemp -d)
node cli/authorities.mjs check "$lock" --sha256 "$pin" \
  --live --save "$run/accounts.json" > "$run/status.json"
```

The CLI reads all three accounts and their possible ProgramData addresses in one batch at finalized commitment. It rejects observations older than the baseline. Add `--min-slot N` to enforce a higher floor. The underlying RPC must be trusted for the current bank. It can return stale or incorrect information.

## Reproduce the result offline

Use the same shell and the file from the previous step. The full RPC observation is intentionally absent from Git. With the saved file and installed dependencies this command needs no network.

```sh
node cli/authorities.mjs check "$lock" --sha256 "$pin" --record "$run/accounts.json"
```

The CLI writes JSON to standard output for a completed comparison, including when the fields changed. Capture the exit code directly before running another command.

| Exit | Meaning |
| --- | --- |
| 0 | Every pinned field matched. |
| 3 | A field changed or coverage is incomplete. Read `changes` and `incomplete` before taking action. |
| 2 | The comparison could not be completed. Check the pin, files, slot and RPC. Do not rely on a result file. |

Inspect the saved machine-readable result with the following command. Each change includes the affected address, field, previous value and current value. A null authority differs from an absent role. The SDK labels the latter `(absent)`.

```sh
node -e '
  const { matched, baselineSlot, slot, changes, incomplete } = require(process.argv[1]);
  console.log(JSON.stringify({ matched, baselineSlot, slot, changes, incomplete }, null, 2));
' "$run/status.json"
```

An expected change still warrants review. Confirm it with the operator and an independent source, review the replacement addresses and code, then [generate a new lock](../../../docs/authority-lock.md) and separately approve its checksum. Never accept a new baseline automatically.

## Run the same check in GitHub Actions

[check.yml](check.yml) is a manual workflow example. It does nothing from this folder. After review, copy it to `.github/workflows/` on the default branch and choose **Run workflow**. It needs only read access to repository contents and uses a [pinned revision of the authority action](https://github.com/qavvi/solana-readiness-action/tree/95727050ade65ee1fb34258a5fac3102d30632c8/authorities).

The Action reports lock positions, change counts and coverage. Use the CLI for the exact values. Protect workflow edits and run only reviewed revisions. For a release pipeline, keep the approved digest in a protected variable independent of the candidate checkout. A matching checksum authenticates the lock only relative to that pin. An authorized change to both the lock and its pin changes what passes.
