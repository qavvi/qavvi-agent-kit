# Check the Solana accounts behind a USDC checkout

Before releasing a checkout, check two things. Has the authority to mint or freeze USDC changed? Has the program that transfers it changed?

The [merchant example](../merchant/) uses [Circle’s native USDC mint](https://developers.circle.com/stablecoins/usdc-contract-addresses). Its [payment builder](../../../src/capsules/usdc.js) sends a single `TransferChecked` instruction to the [original SPL Token program](https://github.com/solana-program/token/blob/main/interface/src/lib.rs). The [transfer code](../../../src/capsules/token.js) derives the two existing associated token accounts locally. This payment invokes neither Token-2022 nor the associated token program.

## Review the baseline

Qavvi recorded the [two-entry lock](mainnet.lock.json) at mainnet slot **484,780,016** using Solana's public RPC. Both entries and the executable's ProgramData came from one [getMultipleAccounts](https://solana.com/docs/rpc/http/getmultipleaccounts) response at finalized commitment, after checking the genesis hash.

| Lock position | Public account | What the RPC reported |
| --- | --- | --- |
| 1 | [USDC mint](https://explorer.solana.com/address/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v) | Six decimals, owned by the original SPL Token program. The mint and freeze authorities were two distinct addresses. The lock excludes changes to total supply. |
| 2 | [SPL Token program](https://explorer.solana.com/address/TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA) | The [ProgramData account](https://explorer.solana.com/address/3gvYRKWyXRR9xKWe1ZjPhLY5ZJRN7KDB4rFZFGoJfFk2) showed deployment slot 419,472,000 and no upgrade authority. The lock hashes all 108,600 bytes after the loader header, including any padding. |

These pins record Qavvi’s observations and imply no endorsement by Solana or Circle. Review the full addresses and deployment independently before adopting the lock. A matching hash cannot establish who controls a key, whether the code matches its source, or whether a particular payment settled.

## Check a fresh slot

From an Agent Kit checkout with Node.js 22.13 or newer and project dependencies installed, run the following commands in one shell. The check reads public accounts only. It needs no customer data, wallet or signing key.

```sh
lock=examples/solana/usdc-authorities/mainnet.lock.json
pin=a3fe93c131eca615fdd47e3bec278b578eee9027c51426f79684508eb704373f
run=$(mktemp -d)
node cli/authorities.mjs check "$lock" --sha256 "$pin" \
  --live --min-slot 484780017 --save "$run/accounts.json"
```

The CLI verifies the lock bytes against the pin before contacting the RPC. The slot floor above requires an observation after the baseline. For a release, raise it to a recent slot you independently trust. The RPC may return stale or incorrect data. The JSON field `consensusVerified` stays `false`.

| Exit | Release decision |
| --- | --- |
| 0 | Both entries matched with complete coverage. Continue with the separate [payment review and settlement checks](../../../docs/usdc-guard.md). |
| 3 | Stop and review `changes` and `incomplete`. Each change identifies the account, field, old value and new value. |
| 2 | Stop. Check the pin, input, slot floor and RPC availability. No comparison succeeded. |

Replay the saved observation offline in the same shell. This checks the same bytes again and cannot reveal later changes.

```sh
node cli/authorities.mjs check "$lock" --sha256 "$pin" \
  --record "$run/accounts.json" --min-slot 484780017
```

For unexpected changes, compare with an independent provider and confirm the change with the operator before [reviewing a replacement lock](../../../docs/authority-lock.md). Never generate a replacement pin in the release job.

## Run manually in GitHub Actions

Review [check.yml](check.yml) and the [pinned Action](https://github.com/qavvi/solana-readiness-action/tree/47ff0806d7f81f5e7d8308d3c0c35d07f0fc352f/authorities). Copy the workflow to `.github/workflows/` on the default branch, preserve the lock path and choose **Run workflow**. It requests read-only access to repository contents. The job reports the observed slot, changed field count and whether the deployment changed. Use the CLI for the individual values.

The example embeds a fixed digest for reproducibility. Protect workflow changes. For a production release, keep the approved digest in protected configuration separate from the candidate checkout. Anyone who can change both the lock and its pin can redefine the baseline.
