# Rehearse a USDC checkout without moving funds

Test the [USDC signing flow](usdc-guard.md) with a live hardware review and a local [LiteSVM](https://www.litesvm.com/docs/typescript/getting-started) execution. The command creates disposable wallet addresses and synthetic token accounts in memory. It never connects to a wallet extension, requests real balances or submits anything to Solana.

Use an SDK build that includes `qavvi-check-usdc --rehearse`. Install the optional packages in the same project.

```sh
npm install --ignore-scripts litesvm@1.6.4 @solana/kit@8.7.0
npx --no-install qavvi-check-usdc --rehearse
```

From the Agent Kit checkout, run `npm run capsules:usdc -- --rehearse` instead. Network access is required for the encrypted review and public attestation data. The command accepts no recipient, wallet key or amount.

## What the command verifies

1. It builds one 1 USDC transfer with the mainnet mint address and an isolated VM blockhash. All balances and mint data are synthetic.
2. The SDK verifies the pinned Intel TDX hardware evidence and the ML-DSA-65 payment review. Both account checks and both unsigned simulations run locally.
3. A disposable Ed25519 signer signs once. The SDK checks the exact wire bytes. LiteSVM executes the signed transaction with signature and blockhash checks enabled.
4. The command compares the execution signature, both token balances, the fee debit and the unchanged account data with the expected result.

| Local account | Before | After |
| --- | ---: | ---: |
| Sender USDC | 1.750000 | 0.750000 |
| Recipient USDC | 0.125000 | 1.125000 |
| Fee payer, lamports | 3,000,000 | 2,995,000 |

Look for `signatureMatches: true`, `balanceChangesVerified: true` and `simulations: 2`. The command leaves `submittedToNetwork` and `mainnetSettlementVerified` false. A successful rehearsal tests the SDK and local execution. Real wallet approval, funding and [merchant settlement](usdc-settlement.md) still need separate checks.

## Test without a network

Run `node --test tests/usdc-rehearsal.test.mjs` from the Agent Kit checkout with the optional packages installed. This suite uses a local test worker and simulated attestation evidence. It runs LiteSVM and checks that invalid signatures and unexpected account changes fail.
