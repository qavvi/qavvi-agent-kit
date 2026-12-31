# Solana vault pilot

This experiment tests one trade of 0.0005 wrapped SOL for USDC in one Raydium CPMM pool. The [vault program](../programs/qavvi-vault/README.md) checks an ML-DSA-44 authorization before it can move the vault's tokens. An Ed25519 payer registers the vault, funds it and signs the outer Solana transactions. That payer alone cannot approve a trade. The trade, amounts and accounts are public. This flow provides no confidentiality or hardware attestation.

**This software is unaudited.** The [compiled program tests](https://github.com/qavvi/qavvi-agent-kit/actions/runs/50262344806) used a local Solana VM, Raydium's compiled program, a pool snapshot and synthetic user balances. A reproducible build, quote, simulation or submission alone cannot establish a finalized mainnet swap.

## Read-only checks

From a clean Agent Kit checkout with Node 24 and `npm ci --ignore-scripts`, run these commands without a wallet.

```sh
npm run vault -- status
npm run capsules:pilot -- --offline
npm run vault -- artifact /path/to/qavvi_vault.so
```

The first reads mainnet for program presence, the Raydium deployment, current pool price and rent. The second checks the [signed test vector](mainnet-pilot.md) locally. The last checks the exact pilot ELF. Use the pilot binary from the [build workflow](../.github/workflows/vault.yml), or reproduce its locked build with the same tools and pilot ID. The default fixture build is different.

| Release input | Required value |
| --- | --- |
| Program ID | `DZe5ANXBu7nsma8pa6HJjToKsGoMYVdmtkqJq4dXdHar` |
| ELF size | 303952 bytes |
| SHA-256 | `272b27f546ac07d946fe4df3ce8f2bd56c96031d1ea94e9a941f61bc55aad09a` |

Never send funds to this program ID, a test address or the vault directly.

A deployment is a separate operation by the program owner. The CLI does not deploy or upgrade programs. Review the [Solana deployment process](https://solana.com/docs/programs/deploying), exact program allocation, temporary buffer, deployment fees and upgrade authority separately. Require an independent review before risking funds. Obtain the trusted upgrade authority and deployment slot through a separate channel. Use `immutable` only for a deployment whose upgrade authority has been removed.

```text
npm run vault -- inspect <authority> <slot>
```

This checks mainnet genesis, runtime features, loader ownership, executable bytes, upgrade authority and deployment slot. Both program inspections and settlement rely on the public Solana RPC. A compromised RPC can misreport chain state. A program with an upgrade authority can change after inspection.

## Identity and limits

The operator CLI runs only from the repository. Use an isolated account on a trusted host with a private `~/.config/qavvi` directory. Run `npm run vault -- init` once and enter a strong, unique passphrase in the terminal. The CLI creates a dedicated fee payer and ML-DSA-44 key in `~/.config/qavvi/vault-pilot-v1/operator.sealed` using scrypt and AES-256-GCM. Back up the encrypted file and passphrase separately. There is no reset or key rotation. Losing either can strand assets.

Use `npm run vault -- addresses` to confirm the payer and vault. For an authorized pilot, fund only the dedicated **fee payer** after verifying deployment and agreeing on a total budget. The operator never needs a seed phrase in a command, URL or chat.

`minimumPilotPayerLamports` includes vault rent, four token accounts, the wrapped SOL input, five 5,000 lamport fees and the payer's rent reserve. It excludes program deployment and external funding costs. Read a fresh estimate before funding. The payer reserve stays in the account. The per-action debit limit below does not enforce a combined budget across separate commands.

For a new exact-size deployment, add `rent.deploymentLamports` to `minimumPilotPayerLamports` and allow for deployment fees, external transfers and any separate deployer reserve. The [loader-v3 implementation](https://github.com/anza-xyz/agave/blob/v4.5.0/programs/bpf_loader/src/lib.rs#L315-L322) credits the upload buffer to the payer before creating ProgramData. Counting both reserves in full would overstate the funding needed. If deployment is interrupted, check the buffer balance before any further action.

## One action at a time

```text
npm run vault -- balances <authority> <slot>
npm run vault -- run <step> <authority> <slot> <max-debit-lamports> [minimum-raw-USDC]
npm run vault -- verify <step>
```

The debit cap is a positive integer in lamports. Only `swap` takes a minimum output in raw USDC units (one USDC equals 1,000,000 units). Choose that minimum independently. The operator enforces the higher of your minimum and the current quote less 0.5% slippage. Inspect the review and type the exact, step-specific phrase only if you authorize that action. Wait for verification and check balances before proceeding. Use a single operator and a single journal.

| Step | Effect |
| --- | --- |
| `register` | Prepare the post-quantum key and create the vault's two empty associated token accounts in one transaction. The empty vault can now retire even if funding is cancelled. |
| `fund` | Create the payer's two token accounts if needed, transfer exactly 500,000 lamports into the vault's existing WSOL account and synchronize its balance. |
| `swap` | Approve a single trade with the signed nonce, expiry, pool, accounts, input and minimum output. The vault verifies the signature and checks balance changes. |
| `collect` | Approve withdrawal of all received USDC to the payer's USDC account. |
| `refund` | If abandoning an unexecuted trade, authorize withdrawal of the remaining WSOL to the payer's WSOL account. It stays wrapped. |
| `exit` | Permanently retire an empty vault. Return excess vault rent and close its two token accounts. A 16-byte terminal record prevents reinitialization. The payer's token accounts remain open. |

The ordinary sequence uses `collect`. Use `refund` only after resolving any pending trade. Do not retire with any unresolved funding attempt. A failed or ambiguous action can require manual recovery.

## Receipts and recovery

The operator writes an exclusive owner-only `attempt-<step>.json` file before simulation. The signed bytes can authorize the transaction while valid. Keep them private. Simulation uses signature verification. The CLI requests preflight and zero RPC retries, and never automatically resubmits. If a command fails, preserve the journal and use `verify`. Do not delete a reservation or initialize another identity to bypass it. A missing finalized transaction can still be pending.

`verify swap` compares the exact signed transaction with a finalized mainnet record and checks the signatures, fee, Raydium invocation and token deltas. Preserve the original approved terms independently. The read-only SDK exports `inspectVaultTransaction`, `inspectVaultSettlement` and `verifyVaultSettlement` from `@qavvi/capsules/mainnet`. The first two inspect supplied evidence offline. Only the last queries finalized chain state.

In this checkout, both swap settlement readers require a single `getTransaction` result. For offline inspection, pass the decoded result without its JSON-RPC envelope. Any `signature` or `transactionId` label must match the fee payer's signature. The record must contain `"err": null` in `meta`. An extra `meta.error` field fails verification even when null.

The optional `transactionIndex` and `meta.computeUnitsConsumed` accept nonnegative safe integers, including zero. Missing or null means unknown. A reported count above the signed V1 compute limit fails even when the balances match. Incomplete balance rows, gaps in inner instructions and nonempty rewards also fail. These checks are newer than Capsules 0.38.0. They cannot independently establish inclusion or finality.

For explicit payer recovery, `npm run vault -- recover-payer` asks for confirmation and the passphrase, then writes an **unencrypted** Solana CLI key to `recovered-payer.json` next to the sealed identity. It refuses to overwrite an existing file. Anyone with this file controls the payer. It cannot replace the vault's ML-DSA key. Keep the encrypted backup and never publish either file.
