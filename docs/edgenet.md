# A native ML-DSA-44 fee payer on Solana Edgenet

Qavvi sent **0.001 test SOL** on December 18, 2026. One ML-DSA-44 signature authorized the native v2 System transfer. The same account paid the **5,000 lamport** network fee. There was no Ed25519 cosigner, fee sponsor or custom vault in the v2 transaction.

| Finalized slot | Action | Signer and fee payer | Sent | Fee |
| --- | --- | --- | ---: | ---: |
| 555480 | Fund the new address | Ed25519, legacy transaction | 2,000,000 lamports | 5,000 |
| 555506 | Spend from that address | ML-DSA-44, native v2 | 1,000,000 lamports | 5,000 |

The second transaction debited 1,005,000 lamports from `mfeFx1xvbVUbfvfSfYzjpMP8cW4WPPfhPuP7X16gNzm`. It credited 1,000,000 lamports to `GPhc7rtrhjXVojvzoiV1F2GnAoUcQA1XhvNV3A9iABF5`. The fee payer had 995,000 lamports left. Both transactions used disposable keys and faucet funds. This exercise covers a transfer on a temporary test cluster. The [Raydium swap on devnet](pq-swaps.md) is a separate experiment.

**Native transaction ID**

```text
5f106b7314e9fca327378d3152627dc1067c07ea6b8dea9d8da6f4146e7d20b1
```

## Verify the two transactions

On December 28, 2026, Edgenet returned a different genesis hash. The original transfer still verifies offline. Live settlement checks for the old cluster stop at the genesis mismatch. For a read-only example on the newer cluster, [verify a transaction with two ML-DSA-44 signers](typed-signers.md#check-a-public-edgenet-sample).

[Download the public RPC records and signed bytes](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/edgenet-ml-dsa-transfer.json). From a checkout of the Agent Kit with Node.js 24.22.1 or later, run the following commands.

```sh
npm ci --ignore-scripts
npm run capsules:verify-edgenet
npm run capsules:verify-edgenet -- --settlement
```

The first verification works offline. It reconstructs the funding instruction, checks its Ed25519 signature, derives the canonical native fee payer from the ML-DSA-44 public key, verifies the signature with the sender address as context, recomputes the transaction ID and reconciles the recorded balances. The result says `finalized: false` because this mode checks a snapshot. A signature alone cannot establish inclusion or finality.

The second verification checks the genesis hash and requests both records with finalized commitment from [Edgenet](https://edgenet.solana.com/). It fails if the RPC is unavailable, has reset or no longer serves the records. A successful online check trusts the selected RPC's report of finality. No wallet, key or transaction submission is involved.

This checkout compares [each observation with its own archive](readiness.md#compare-two-observations-of-one-sol-transfer), starting with the native transfer. Both transactions were first in their respective slots (index 0) and each reported 150 CU. A different or missing position, compute count or loaded account byte count stops the check. The signed bytes, slot, fee and all starting and ending lamport balances must also agree. For example, increasing the payer's starting and ending balances by one lamport preserves the debit but fails the comparison. The command exits 1 without a report on disagreement. Capsules 0.38.0 predates this stricter comparison.

For an independent lookup against the original cluster, use `getGenesisHash` first and compare with `wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk`. This Edgenet build accepts a hex transaction ID.

```sh
curl -fsS https://edgenet.solana.com -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getGenesisHash","params":[]}'
curl -fsS https://edgenet.solana.com -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"getTransaction","params":["5f106b7314e9fca327378d3152627dc1067c07ea6b8dea9d8da6f4146e7d20b1",{"encoding":"base64","commitment":"finalized","maxSupportedTransactionVersion":2}]}'
```

## What the hardware checked

Before signing, the client checked the exact 164-byte v2 message and committed it to a fresh challenge. The pinned Intel TDX worker checked the equivalent v0 transfer against the wallet policy, covering the sender, recipient, amount and blockhash. The client verified the attestation and signed receipt and checked the receipt again after settlement. **The native v2 parser runs on the client.** Simulation and publication reveal the transaction to the RPC and the chain.

The public record verifies the transaction. The operator keeps the private review opening separately. For this run the receipt SHA-256 was `cbc4b171d5243bea748953481b8b99db0c768a07eb1ee2a12ec08c3c1c9218c9`. This fingerprint only identifies the receipt. Reproducing the historical hardware check requires the private opening. Run `npm run capsules:edgenet-probe` to perform a fresh [attested review](edgenet-review.md) without spending.

An operator holding the original opening can run `node examples/solana/verify-edgenet.mjs --private-review < opening.private.json`. This reads the file locally, checks the policy and receipt fingerprint and requests current Intel verification collateral. The opening stays out of the output and repository. This optional check applies only to the historical example.

## Integrate the SDK

Install [`@qavvi/capsules` from npm](https://www.npmjs.com/package/@qavvi/capsules) in your app and verify the recorded transfer offline. The disposable signing pilot is available only in the Agent Kit checkout.

```sh
npm install @qavvi/capsules
npx --no-install qavvi-verify-edgenet
```

To build from source, run `npm run capsules:pack` from the installed Agent Kit checkout and install the resulting archive in your app.

```js
import { inspectEdgenetTransfer } from "@qavvi/capsules/edgenet";
import { verifyEdgenetSettlement } from "@qavvi/capsules/edgenet-settlement";

// Supply the terms and ID your app recorded independently of the RPC.
export async function verifyPayment(wire, {sender, recipient, lamports, transactionId}) {
  const signed = inspectEdgenetTransfer(wire);
  if (signed.feePayer !== sender) throw new Error("Unexpected fee payer");
  return verifyEdgenetSettlement({wire, sender, recipient, lamports, transactionId});
}
```

Amounts are positive decimal strings in lamports. The profile requires one canonical ML-DSA-44 signer, one System transfer of at most 1 test SOL, fixed compute settings and a 5,000 lamport settlement fee. The network identity is checked separately because the signed wire contains no genesis hash. The [typed signer inspector](typed-signers.md) also supports general v2 inspection. See the [merged SIMD-0759 text](https://github.com/solana-foundation/solana-improvement-documents/blob/74c50984158b8fd7271cd4af95e274aa9b0e96e7/proposals/0759-typed-transaction-signers.md).

In this checkout, `inspectEdgenetSettlement` and `verifyEdgenetSettlement` check the reported compute count against the 20,000 CU limit signed by the payer. A report of 20,001 CU fails even when every balance matches. They also check the [signed 65,536 byte limit](readiness.md#what-a-replay-needs) whenever the provider reports `meta.loadedAccountsDataSize`, even without a CU count. An omitted or null count stays unknown. Supply counts as nonnegative integers. Quoted numbers fail. This checks consistency with the signed message. It cannot independently measure execution or prove finality. Capsules 0.38.0 predates this check.

This checkout also checks the [reported transaction position](readiness.md#read-a-saved-result-without-losing-precision) for direct transfers and swaps. For example, `transactionIndex: 0` is valid and `transactionIndex: "0"` fails. Omit the field or use `null` when it is unknown. Any `signature` or `transactionId` label must match the signed transaction's ID. A consistent snapshot alone cannot prove inclusion.

The legacy funding transfer and the native payment have separate signatures and receipts. [Check both receipts together](migration.md#link-funding-to-a-later-payment) to verify the payer and reported order offline. Both are single System transfers with static accounts. Both readers reject program return data and unexpected address groups. When the RPC reports loaded addresses, the object must contain exactly two empty arrays, `writable` and `readonly`.

## Run the pilot intentionally

Only the repository example can request faucet funds. `npm run capsules:edgenet` prints help. Passing `-- --send-on-edgenet` explicitly creates disposable keys, requests 0.003 test SOL, checks [proof of control](migration.md), funds the ML-DSA-44 account, reviews a fresh native transfer and submits each simulated transaction once. It accepts no wallet, network or amount overrides. Keys are discarded and remaining faucet balances cannot be recovered.

The repository pilot checks the signed 20,000 CU limit twice. If simulation reports more, the pilot stops before submitting the native transfer. A conflicting execution count after submission stops verification without retrying. The earlier legacy migration has its own transaction ID and may already have executed.

If an RPC fails after submission, inspect the journal and look up the recorded ID before taking any other action. Keep the temporary journal private, especially `opening.private.json`. Copy any receipts you want to retain into protected storage. Only `public.json` is intended for sharing.

## Activation and mainnet

`npm run capsules:readiness` checks both cluster identities, software versions, rent requirements and the SDK's feature policy without a wallet. Support for the Edgenet test feature applies only to that pinned cluster. Mainnet migration remains disabled until an independently reviewed production feature ID and transaction format are supported. Track [Solana's activation status](https://solana.com/upgrades/post-quantum-transaction-signing) separately. The [mainnet vault pilot](vault-operator.md) uses a different authorization path and has its own deployment and funding requirements.
