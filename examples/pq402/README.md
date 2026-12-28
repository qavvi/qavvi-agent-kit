# PQ402 interoperability lab

**Can an agent require a post-quantum signature on the transfer itself?** This example verifies every transaction signer on a public Solana Edgenet payment. When the buyer requires native mainnet signing, it stops before the wallet is called. Bridge Mode requires a separate, explicit choice.

This is an independent Qavvi example for [PQ402 SDK 0.9.1](https://www.npmjs.com/package/@pq402xyz/sdk/v/0.9.1). The lab uses the Capsules source in this checkout. No wallet, API key, funding or token is required.

## Run the demo

Use Node 22.22 or 24.22. From the repository root, install both lockfiles and run the offline checks.

```sh
npm ci --ignore-scripts --no-audit --no-fund
cd examples/pq402
npm ci --ignore-scripts --no-audit --no-fund
npm run demo
npm test
```

The demo never broadcasts. It generates disposable wallets, a random blockhash and local facilitator keys. A local HTTP 402 response exercises the published SDK's prepareBridgePayment flow. The wallet signs only these synthetic transactions.

| Question | How to check |
| --- | --- |
| Did both signers use ML-DSA-44? | The two SDKs check [the same public bytes](./fixtures/README.md). Both reject a change to either signature. |
| Can a native-only request switch to Bridge? | The lab rejects the request. [Signing policy tests](./signing-profile.test.mjs) also reject mixed signers, including an Ed25519 fee payer. |
| Did the merchant check the review itself? | [The verifier](./proof.mjs) checks the signed Capsule and binds each share to an independent invoice, transaction, authorization and facilitator receipt. |
| Can an agent exceed the budget? | [The ledger](./budget.mjs) reserves the full transfer before the Ed25519 wallet call. Try the refused fee and amount cases in the demo. |
| Will newer Capsules releases install? | [Reproduce npm resolution and check the runtime separately](./COMPATIBILITY.md). |

## Optional live checks

Run these from this directory. They make separate network requests. Neither sends a payment.

```sh
npm run demo -- --hardware
npm run benchmark -- --live
```

The first command requests live Intel TDX reviews of synthetic SOL and USDC terms from Qavvi. It checks the SDK's pinned worker, measured software, Intel evidence and ML-DSA-65 review signatures. The receipt issuer and wallet remain local. The offline demo also covers split payments with a software worker. There is no automatic fallback if hardware verification fails.

The second reads the published two-signer transaction and its containing block from one Edgenet RPC at slot 769025. It compares the full transaction bytes, execution status, fee, balances and compute usage. RPC history can disappear after a reset. Use `npm run benchmark` for the offline signature checks and local timing results.

## What a merchant can establish

[Mainnet Bridge](https://pq402.com/docs/bridge) uses Ed25519 for the wallet transfer. ML-DSA-65 signs the authorization and receipt. [Capsules](https://pq402.com/docs/review) reviews equivalent v0 transfer terms for each recipient. The enclave does not execute or inspect the complete legacy Bridge transaction.

1. Obtain the invoice, network choice, payer, blockhash, price, recipients, trusted authorization key and facilitator receipt key independently of the submitted proof. Use a unique resource URL or expected checkout order digest for each purchase.
2. Use the review and beforeSign callbacks in [bridgeHooks](./proof.mjs) together. The local [wire reader](../../src/capsules/pq402-wire.js) checks the draft and the exact wallet request, including accounts, instructions, priority fee settings and authorization memo. The budget gate runs after ML-DSA-65 authorization and before the wallet signs.
3. With the payer's consent, call `verifyMerchantProof({signedTransaction, authorization, receipt, evidence}, invoice)` in a trusted local process. Use [lab.mjs](./lab.mjs) for the input shapes. The verifier checks the exact signed bytes, signatures, pinned hardware review, per-share terms, challenge and receipt time. It rejects receipts outside the review window. The separate software example cannot return a hardware pass.
4. Check finalized execution and prevent duplicate fulfillment independently before delivering anything. A correctly signed receipt can be generated without sending a transfer, as this lab demonstrates. The verifier always reports `authorizesCredit: false`.

Keep private evidence out of public URLs, logs and analytics. It contains clear payment details. The lab prints only results and a public fixture ID.

## Boundaries

- [Solana native signing](https://solana.com/upgrades/post-quantum-transaction-signing) is a separate capability. An Edgenet signature check establishes neither the network of origin nor validator consensus. This lab refuses native mainnet unconditionally.
- The lab uses an in-memory budget for each run. For persistence, use a private local SQLite file shared by all cooperating spenders, as in the [tests](./budget.test.mjs). Per-call and UTC daily limits apply to transfer amounts by asset. The per-call fee ceiling uses a configured base fee plus the decoded priority fee. No quote, simulation, account state or remaining balance is fetched.
- A reservation remains charged after an uncertain outcome. Reconcile it before considering another payment. Keep the signer behind the same policy boundary. A local ledger cannot constrain software that has separate access to wallet keys.
- This developer example does not change published npm packages or enable a production checkout. Use the [security model](https://pq402.com/quantum) to distinguish transaction signatures, receipt signatures and custody.
