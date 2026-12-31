# Check a finalized Solana transaction

Keep the original private review and get the transaction signature from the wallet. Supply the expected worker fingerprint independently of the review file. Choose the network in your application before opening a review.

The verifier supports a single native SOL transfer, a classic SPL Token `TransferChecked` between existing associated token accounts, or a direct Raydium CPMM `SwapBaseInput`. Legacy and v0 messages must have one signer and no lookup tables. Token-2022, routed swaps, account creation and additional instructions are outside this policy.

## Verify a saved devnet review

The standalone SDK exports the verifier from `@qavvi/capsules/settlement`. In the full Agent Kit, import it from `qavvi-agent-kit/solana/settlement`.

```js
import { verifyDevnetSettlement } from "@qavvi/capsules/settlement";

export async function checkPayment(review, signature, trustedWorkerPin, verifyHardware) {
  const result = await verifyDevnetSettlement({
    review,
    signature,
    workerPin: trustedWorkerPin,
    verifyHardware,
  });

  switch (result.kind) {
    case "sol-transfer":
      return { recipient: result.recipient, lamports: result.lamports };
    case "spl-transfer":
      return { recipient: result.recipient, mint: result.mint, amount: result.amount };
    case "raydium-swap":
      return {
        pool: result.pool,
        input: result.amountIn,
        minimumOutput: result.minimumAmountOut,
        actualOutput: result.amountOut,
      };
  }
}
```

Use the same trusted [hardware verifier](capsule-tdx.md) that checked the original review. A hardware review fails if its verifier is absent or rejects the evidence. For software reviews, omit the verifier. The result then reports `hardwareVerified: false`.

## Verify an existing mainnet transaction

Use the separate SDK method `verifyMainnetSettlement` only when the wallet already has the signature and a hardware-attested mainnet review. It never connects to a wallet, signs, quotes, or submits a transaction. The devnet command and example above remain devnet only.

```js
import { verifyMainnetSettlement } from "@qavvi/capsules/settlement";

export async function checkExistingPayment(review, walletRecord, trustedRelease) {
  return verifyMainnetSettlement({
    review,
    workerPin: trustedRelease.workerPin,
    verifyHardware: trustedRelease.verifyHardware,
    expectedSignature: walletRecord.signature,
    expectedChallenge: walletRecord.challenge,
    maxFeeLamports: walletRecord.maxFeeLamports,
  });
}
```

Pin the [verified Intel TDX release](capsule-tdx.md) and provide its verifier from trusted code. A missing or rejected verifier, a software review or a signature that does not authenticate the exact reviewed bytes stops the check before the Solana lookup. The optional challenge ties the check to the original wallet session. The optional fee cap is a positive decimal string in lamports.

The only network for this method is [Solana mainnet](https://solana.com/docs/references/clusters) at `https://api.mainnet.solana.com`. Both the attested policy and the [RPC genesis hash](https://solana.com/docs/rpc/http/getgenesishash) must match `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`. A mismatch stops before signature disclosure. There is no endpoint override, redirect, retry or fallback. This method returns `network: "mainnet-beta"` and `hardwareVerified: true` on success.

## Returned fields

Every result includes the transaction `signature`, finalized `slot`, network `fee` in lamports, `sender` and `hardwareVerified`. Token amounts and transfer lamports are decimal strings in the smallest unit. Use `BigInt` for arithmetic. Use the mint decimals to format a display value.

| Kind | Additional fields |
| --- | --- |
| `sol-transfer` | `recipient`, `lamports` |
| `spl-transfer` | `recipient`, `mint`, `decimals`, `source`, `destination`, `amount` |
| `raydium-swap` | `pool`, `inputMint`, `outputMint`, `inputDecimals`, `outputDecimals`, `source`, `destination`, `inputVault`, `outputVault`, `amountIn`, `minimumAmountOut`, `amountOut` |

## What the check covers

1. The SDK authenticates the saved review, its exact message and the Ed25519 wallet signature locally. It checks the selected network's genesis hash before looking up the signature. The public RPC receives the signature and request settings. The private review, opening and worker evidence stay local.
2. The RPC must return a successful [finalized transaction](https://solana.com/docs/rpc/http/gettransaction) matching the entire signed transaction, including the signature, version and message bytes. The SDK checks the payer’s network fee and every account's lamport change.
3. For tokens, both [balance snapshots](https://solana.com/docs/rpc/json-structures) must identify exactly the expected accounts by index in the signed message. Each mint, owner, classic token program and decimal count must match. Only raw integer amounts enter the calculation. A transfer requires the exact sender debit and matching recipient credit. Wrapped SOL movements also require matching [lamport changes](https://github.com/solana-program/token/blob/main/program/src/processor.rs).
4. For a [direct Raydium swap](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/instructions/swap_base_input.rs), the input vault must gain exactly what the sender spends. The destination must receive at least the minimum in the signed instruction, even when the review policy permits a lower minimum. The output vault must lose exactly that amount. The RPC must record both [inner token transfers](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/utils/token.rs) with the reviewed accounts and authorities. Missing or extra movements fail verification.

### RPC evidence for legacy and v0 transactions

This revision requires the record to supply `meta.err: null` and every balance entry. An optional `meta.status` must contain exactly `{"Ok": null}`. Conflicting errors, rewards or loaded addresses fail verification. A direct SOL transfer also fails if the record reports token balances, inner instructions or return data, even when the SOL debits and credits add up.

For these settlement checks, `transactionIndex` and `meta.computeUnitsConsumed` can be absent or null. A reported value must be a nonnegative safe integer in JSON. Zero is valid. A quoted number such as `"150"` fails. These fields describe what the RPC reported. Checking their format does not establish block position or measure the compute used by a validator.

## Pending and failed checks

If the RPC returns no finalized record, the verifier throws an error with code `QAVVI_NOT_FINALIZED`. A missing record alone cannot tell you whether a transaction is pending, unknown or unavailable. Keep the original signature and repeat the read-only check later. Do not automatically submit another payment.

Other errors mean settlement could not be verified. The RPC is trusted for cluster identity, finality, execution status and [transaction metadata](https://solana.com/docs/rpc/json-structures). The wallet signature authenticates the transaction bytes. It cannot independently prove the RPC's balance report. The worker’s hardware evidence applies to the review. The transaction and its amounts remain public. This function never signs or broadcasts.

## Check from the terminal

Use the installed verifier and the public transaction signature. This option contacts the public Solana devnet RPC. The default message comparison stays offline.

```sh
npx --no-install qavvi-verify-capsule review.json --pin "$TRUSTED_WORKER_PIN" --devnet-settlement "$SIGNATURE"
```

For an [encrypted review](capsule-check.md#encrypt-a-review) include `--passphrase-file "$SECRET_FILE"`. For Intel TDX include `--tdx trusted-measurements.json`. The CLI reports the transaction kind, slot, network fee and hardware verification status. It omits wallet addresses, signature and amounts. Exit code 0 means verified, 2 means no finalized record was found and 1 means the check failed. None of these results grants signing authority.
