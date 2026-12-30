# Reconcile a Vector swap

[Qavvi’s devnet swap](https://explorer.solana.com/tx/2vgnz4zy1pyjqvpB3anprupHMDzvLtjyVHc14XP8JgecitYkyf5JCbJNwz6VKRyWXdqUAD1UaYELWgxgpWiLexJW?cluster=devnet) authorized a minimum of 98,113 output units. The [archived RPC record](../examples/quantum-readiness/evidence/rpc/06-swap.json) reports 99,144 units arriving in the wallet. The verifier checks that both the outgoing pool transfer and the wallet’s balance change account for those 99,144 units.

The wallet authorized the instructions with Falcon-512. The Solana v1 fee payer signed the transaction with Ed25519. The signatures authenticate the instructions. An RPC supplies the evidence about execution.

## Replay the record

Install Capsules 0.37.0 from npm. Run the following check offline after installation. It uses [public prior state](../tests/fixtures/vector/06-swap-prior.json) and [a swap policy](../tests/fixtures/vector/06-swap-policy.json) stored separately from the RPC record.

```sh
npm install @qavvi/capsules@0.37.0
sdk=node_modules/@qavvi/capsules
d="$sdk/tests/fixtures/vector"
record="$sdk/examples/quantum-readiness/evidence/rpc/06-swap.json"
npx --no-install qavvi-vector-settlement "$record" \
  --state "$d/06-swap-prior.json" --policy "$d/06-swap-policy.json" \
  --output-decimals 6 --max-fee 5000 --max-payer-debit 1513950 \
  --record "$record"
```

Replace `--record FILE` with `--live-devnet` for a fresh read. The verifier checks the network identity, then requests the verified transaction ID with finalized commitment from Solana devnet. It never sends the signed bytes, state or policy. Both modes are read-only.

The CLI returns a JSON report on success. Exit code 2 means an input, RPC call or reconciliation check failed. Exit code 3 means the transaction result was null. Devnet can prune history.

The CLI checks the [original JSON](readiness.md#read-a-saved-result-without-losing-precision) of both the signed input and the separate `--record` file, each up to 32 KiB. Duplicate keys, fractional instruction indexes and conflicting transaction IDs fail before the CLI reports a match. For an independent comparison, use your own saved signed binary as the first argument. The example above reads both inputs from the same public archive.

The same CLI checks [prior state and policy](vector.md#supply-your-own-trusted-inputs) separately before any devnet request. Each file has a 32 KiB limit. A repeated field such as `minOutputUnits` fails even if one value matches the signed minimum.

For JavaScript replay, supply the full balance and inner instruction arrays, including each token’s raw amount and decimals. The verifier rejects gaps in arrays and ignores inherited values. Swap reconciliation checks `meta.computeUnitsConsumed` against the compute limit when present. Only the [compute profiler](vector.md#measure-compute-in-a-vector-transaction) requires that field.

## Read the amounts

| Report field | Observed value | Meaning |
| --- | ---: | --- |
| `slot` | 535,977,736 | RPC slot, within the signed validity window |
| `inputLamports` | 10,000,000 | SOL wrapped and transferred into the pool |
| `minimumOutputUnits` | 98,113 | Signed floor for this trade |
| `outputUnits` | 99,144 | Credit to the wallet’s token account, in base units |
| `feeLamports` | 5,000 | Network fee |
| `inputAccountRentLamports` | 754,475 | Temporary wrapped SOL account funding, returned to the Vector wallet on close |
| `outputAccountRentLamports` | 754,475 | Funding left in the new destination account |
| `payerDebitLamports` | 1,513,950 | Fee plus both account deposits |
| `walletDebitLamports` | 9,245,525 | Trade input less the returned account deposit |

At six decimal places, the output is 0.099144 tokens. The SDK uses integer amounts throughout. It ignores display values and program log text. A negative wallet debit means the refunded deposit exceeded the input.

## Use the SDK

Import from `@qavvi/capsules/vector-settlement` in your app or `qavvi-agent-kit/solana/vector-settlement` in the repository. Keep a copy of the signed bytes and pin your own trusted public key, prior nonce, account addresses, swap limits, output precision and fee budgets. A record cannot establish its own expected policy.

```js
import {
  inspectVectorSwapSettlement,
  verifyVectorSwapSettlement,
} from "@qavvi/capsules/vector-settlement";

const expected = {
  wire, // Uint8Array saved by the app, including the v1 fee signature
  priorState, // See the Vector prior state format
  policy, // VectorSwapPolicy
  outputDecimals: 6,
  maxFeeLamports: "5000",
  maxPayerDebitLamports: "1513950",
};

const archived = inspectVectorSwapSettlement(record, expected);
const live = await verifyVectorSwapSettlement(expected);
```

Pass the result object from a base64 [getTransaction](https://solana.com/docs/rpc/http/gettransaction) query to the offline function. Use safe JSON integers or canonical unsigned decimal strings for slots, lamports and fees. Keep raw SPL token amounts as decimal strings. Preserve the original numeric account indexes, decimals and instruction stack heights.

## What can fail

- **Authorization.** The [Vector verifier](vector.md) checks the Ed25519 envelope, Vector authorization, prior nonce and instruction digest. The swap must use the canonical Raydium devnet pool and supported account permissions.
- **Transaction.** The observed bytes must exactly match the signed transaction. The result must report success within the signed expiry. The verifier expects [one 5,000 lamport signature fee](https://solana.com/docs/core/fees/fee-structure) plus the [v1 priority fee](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0385-transaction-v1.md). The app limits both the network fee and the full payer debit.
- **Execution record.** The verifier rebuilds the expected [inner calls and account changes](https://solana.com/docs/rpc/json-structures). It checks the associated token account setup, wrapped SOL funding, sync, trade, two nested SPL transfers and account closure. All lamport balances must reconcile. Missing movements, extra calls and token owner or mint changes fail.

This profile supports a fresh wrapped SOL account and either a new or an existing output account. It excludes pre-funded temporary accounts, Token-2022 and multi-hop routes. It does not evaluate price fairness, independently establish the prior nonce or verify the underlying program deployment.

A matching record sets `balancesMatched` and `innerInstructionsMatched` to true. Only the live lookup sets `rpcFinalized` to true. Both modes rely on RPC metadata, which a dishonest source could fabricate consistently. `executionVerified` and `finalityVerified` stay false. No block inclusion, validator consensus or current account state follows from this report.
