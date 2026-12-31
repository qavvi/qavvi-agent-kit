# Verify a Vector swap on Solana devnet

`verifyDevnetPqSwapSettlement` checks whether a particular signed swap finalized and the expected tokens moved. It reads Solana devnet directly. It never requests a signature, submits a transaction or moves funds.

Use `verifyDevnetPqSwap` for the combined ML-DSA-44 authorization and settlement check. Its optional hardware check covers the inner Raydium message. The outer V1 envelope is built and verified by the client.

The lower-level `verifyDevnetPqSwapSettlement` function is for callers who manage authorization separately. Before using it, independently verify the Vector account's key, nonce, program identity and ML-DSA-44 authorization against the same transaction. Keep the terms from the approved swap, the transaction bytes after the fee payer signs, and the transaction ID obtained from that signature. Values copied from a block explorer or an untrusted receipt alone cannot establish what you approved.

```js
import { verifyDevnetPqSwapSettlement } from "qavvi-agent-kit/solana/pq-settlement";

const result = await verifyDevnetPqSwapSettlement({
  signedTransaction, // Uint8Array, including the trailing Ed25519 signature
  signature,         // base58 transaction ID from those 64 bytes
  feePayer,
  authority,         // Vector PDA, distinct from the fee payer
  pool,
  inputMint,
  outputMint,
  source,
  destination,
  inputVault,
  outputVault,
  inputDecimals,
  outputDecimals,
  amountIn,
  minimumAmountOut,
  maxFeeLamports: "10000",
});

const credited = BigInt(result.amountOut);
```

Use base58 strings for addresses, numbers for decimals and positive decimal strings for all quoted amounts and fee limits. The output credit is a decimal string in raw token units. The returned fee is a number in lamports.

## What gets checked

- The 3,112-byte [V1 transaction](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0385-transaction-v1.md) has one Ed25519 fee payer. Its signature verifies over the entire message and matches the expected ID. The profile accepts explicit compute and data limits with zero priority fee.
- Two top-level instructions invoke the [experimental Vector program](https://github.com/solana-foundation/solana-keychain/blob/afb8d3ab91ba9dc07371bb08182b1555c1b3665c/typescript/packages/vector/src/program.ts) at `74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv`. The first has one 2,420-byte authorization and a finite expiry. The second executes one exact-input Raydium CPMM swap using the Vector account as authority. The program, pool, vaults, mints, associated token accounts and permissions must match the canonical route.
- The devnet genesis hash must match. A finalized V1 record must contain the exact signed bytes, successful execution at or before expiry, and a fee within the approved cap.
- The execution trace must contain exactly one Raydium call and its two classic SPL Token `TransferChecked` calls. Account indices resolve against the signed address table. Both trader and vault balances must agree on the exact debit and actual credit, including decimals and token owners. The credit must meet the signed minimum. Only the network fee and matching wrapped SOL movements can change lamport balances.

## Check the reported execution

In this checkout, both devnet swap readers check the compute limit from the signed V1 transaction. For example, the [public devnet swap](../examples/solana/devnet-ml-dsa-swap.json) sets a limit of 600,000 units. A record reporting 600,001 fails even when the token movements match. The example contains signed bytes and authorization evidence. It does not include an execution record or a measured compute count.

The RPC must return one transaction result. If it includes `signature` or `transactionId`, each must match the fee payer's signature. A nested RPC envelope, additional lookup addresses or nonempty rewards fail verification. The optional `transactionIndex` and `meta.computeUnitsConsumed` must be nonnegative safe integers when reported. Zero is a reported value. Missing or null values remain unknown. These readers reject quoted numbers. The separate [readiness archive reader](readiness.md#what-a-replay-needs) also supports decimal strings in saved V1 records.

Both readers require `meta.err` to be null. If present, `meta.status` must be `{"Ok": null}`. An extra `meta.error` field makes the record invalid even if its value is null.

These checks are newer than Capsules 0.38.0. They test consistency with the signed transaction and cannot authenticate the reported position or measure execution independently.

## Limits and recovery

The public RPC sees your IP and the transaction ID. It supplies finality, inner instructions and balances. This check does not independently verify validator consensus, protect the fee payer's Ed25519 key or make public swap details private. Keep the returned record local if it would link a user to a wallet. Supply a custom `fetch` only for a trusted transport or an offline test.

If an RPC lookup returns no finalized record, the verifier throws with code `QAVVI_NOT_FINALIZED`. Recheck the same signature and signed bytes later. A missing result, timeout or verification error cannot tell you that a swap failed to land. Never automatically sign or send a replacement. Checking the same transaction twice is safe. Applications crediting a ledger should enforce uniqueness by network and signature.

For an ordinary wallet swap without the Vector wrapper, use the [direct settlement verifier](./capsule-settlement.md).
