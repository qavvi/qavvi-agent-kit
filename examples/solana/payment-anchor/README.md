# Bind a payment signature to an earlier review

This experiment answers a question the [public payment audit](../public-payment/README.md) cannot. Can a verifier tell that a specific signed hardware review existed when a wallet signed?

The client asks the pinned Intel TDX worker to review a plain v0 SOL transfer. It then computes a digest over the signed response and adds it to a [Solana Memo instruction](https://spl.solana.com/memo). An ephemeral key signs the resulting two-instruction message. The memo covers a specific ML-DSA-65 binding signature. Knowing the amount, recipient and challenge alone cannot produce that reference.

The verifier checks the Ed25519 signature over the **complete** message, permits only the precise transfer and memo layout, reconstructs the original transfer, checks the signed hardware evidence and recomputes the digest. The reviewer examined the payment instruction and its original message. The client added the memo afterwards. The digest establishes an ordering dependency, not a wall-clock timestamp or evidence of human approval.

## Run the local rehearsal

Use Node.js 24.22.1 on macOS or Linux. From the Agent Kit repository root, install the optional VM and Kit in a temporary folder. No wallet or funded account is required.

```sh
npm ci --ignore-scripts
deps="$(mktemp -d)"
npm install --prefix "$deps" --ignore-scripts --no-audit --no-fund litesvm@1.6.4 @solana/kit@8.7.0
NODE_PATH="$deps/node_modules" node examples/solana/payment-anchor/rehearse.mjs
```

The hardware request and Intel verification data are live. The VM, blockhash, two accounts and funds are local. The policy uses the existing mainnet transfer schema to review the payment terms. A separate local-only challenge domain keeps this experiment distinct from checkout and retrospective audits.

| Local check | Observed result |
| --- | --- |
| Original packet, 332 bytes | Executed in LiteSVM, 437 CU |
| Recipient credit | 1,000,000 local lamports |
| Payer debit including fee | 1,005,000 local lamports |
| Edit the memo after signing | Wallet signature rejected |
| Sign the changed memo again | VM simulation succeeded, Qavvi verification failed |

Compute use depends on VM version and configuration. No mainnet transaction was sent. A memo alone never authorizes signing or credit. This is an application check. The Memo program does not enforce it. The experiment cannot prove transaction inclusion, execution, finality, freshness or that the payer reviewed the receipt personally. Do not use this proof format for private wallet backups.

Before any real payment integration, add explicit wallet disclosure, verify the complete composed message at handoff, check blockhash freshness and simulate the final wire, and support the two-instruction layout in a separate settlement verifier. The shipped single-transfer verifier deliberately rejects additional instructions.
