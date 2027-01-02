# A native two-signature exchange on Solana Edgenet

At finalized slot **607920** on December 18, 2026 (Pacific time), the buyer exchanged **0.001 test SOL** for **one test token**. The buyer also paid the 10,000-lamport fee. Both wallets signed the same 310-byte v2 message with ML-DSA-44. The 7,778-byte transaction had two instructions, a System transfer from buyer to seller and a classic SPL Token `TransferChecked` from seller to buyer. Both instructions succeeded in the same transaction.

```text
9ef57c1fbf749e065396b1ec809c642328590f18cc1a8a0d22f15a72d241f0f7
```

| Test wallet | SOL before | SOL after | Test tokens before | Test tokens after |
| --- | ---: | ---: | ---: | ---: |
| Buyer and fee payer | 0.002 | 0.00099 | 0 | 1 |
| Seller | 0.001 | 0.002 | 1 | 0 |

The pilot controlled both disposable wallets on one machine and chose the exchange rate. It used a freshly issued, six-decimal test mint `GnVYDnjQnAadfgaqvmgpuELuvuywdhMsnv2E1DtsTUs5` with a supply of one token. There is no USDC, pool, price feed, external counterparty or hardware attestation in this experiment. The [devnet Raydium swap](pq-swaps.md) uses a different signing path.

A separate legacy setup at slot **607903** used two disposable Ed25519 keys, the faucet-funded sponsor and the new mint. It funded both test wallets, created the mint and associated accounts, issued the test supply to the seller and revoked mint authority. That transaction cost another 10,000 lamports. Neither Ed25519 key signed the v2 exchange.

The repository pilot checks the signed 200,000 CU limit before sending the native exchange and again when reading the execution record. An over-limit simulation stops the swap. The separate legacy setup may already have executed. If the record conflicts after submission, inspect the original ID before doing anything else. The pilot never retries the send.

## Verify the public record

The [example JSON](../examples/solana/edgenet-ml-dsa-swap.json) contains the public setup and exchange records. Run these commands from an Agent Kit checkout with dependencies installed.

```sh
node examples/solana/edgenet-swap.mjs
node examples/solana/edgenet-swap.mjs --settlement
```

The standalone SDK also provides `npx --no-install qavvi-verify-edgenet-swap` with the same optional flag. Neither command uses a wallet.

In this checkout, offline settlement, RPC verification and `lookupEdgenetSwap` check the same signed limit of 200,000 CU for the entire exchange. The archived swap reports 255 CU. A report of 200,001 CU fails even if both transfers balance. The same readers check `meta.loadedAccountsDataSize` against the signed limit of 1,048,576 bytes, even without a CU count. A missing or null count stays unknown. This consistency check does not measure execution independently. Capsules 0.38.0 predates it.

The default check independently reconstructs both transactions from pinned terms and checks four signatures across the two transactions. It reconciles the setup balances and exchange deltas, including fees and raw token amounts. It reports `finalized: false` because a snapshot cannot establish finality. The faucet ID is informational. The verifier starts with the funded sponsor's pre-setup balance.

For local checks, pass `proof.record` from the example to `inspectEdgenetSwapSettlement` alongside your approved wire, terms and transaction ID. This checkout checks the same [execution fields](readiness.md#what-a-replay-needs) as the readiness SDK. It rejects JSON-RPC envelopes, conflicting `transactionId` or `signature` labels, and incomplete token balance rows. Include the raw token amount and decimals for both accounts before and after the swap.

With `--settlement`, the verifier also checks the pinned genesis hash and compares both transactions to finalized records from [Solana Edgenet](https://edgenet.solana.com/). This trusts the RPC's account of finality. Test cluster resets and record pruning can make historical lookups unavailable. To query the exchange independently, request `getTransaction` with the hex ID above, base64 encoding, finalized commitment and `maxSupportedTransactionVersion: 2`.

In this checkout the example pins transaction index zero for both records, 28,275 CU for setup and 255 CU for the exchange. It requires the recorded success status, exact signed bytes, fees and absolute balances at each slot. If an RPC reports the same debit against a different starting balance, verification stops. A null result for either transaction means history is unavailable.

## Compare two observations of one swap

Use `verifyEdgenetSwapPair` with two decoded `getTransaction` results and your own copy of the approved swap. This offline API and the stricter example checks are newer than Capsules 0.38.0.

```js
import { verifyEdgenetSwapPair } from "@qavvi/capsules/edgenet-swap";

export function compareSwap(record, reference, { wire, transactionId, terms }) {
  return verifyEdgenetSwapPair(record, reference, { wire, transactionId, terms });
}
```

Both records must match the signed bytes, terms and fixed fee. The SDK checks the slot, transaction index, compute usage, loaded account byte count, all seven accounts' starting and ending lamports and both token accounts' raw balances. It matches the token rows by account index and checks owner, program, mint and decimals. Row order, display amounts and logs do not determine agreement. The swap reader rejects unexpected return data, extra lookup fields and negative zero balances.

An absent or null index, compute count or byte count matches only another unknown value. Zero counts as reported. A mismatch throws. A successful report includes `swapReferenceMatched: true`, `transactionIndex` and `computeUnitsConsumed`. It keeps `finalized: false` and `independentSourcesVerified: false`. Two copies of one record can agree. This method checks the exchange alone. The example above also checks the separate setup.

## Integrate the read-only SDK

Import `@qavvi/capsules/edgenet-swap` or `qavvi-agent-kit/solana/edgenet-swap`. A public explorer can recover the signed terms by ID.

```js
import { lookupEdgenetSwap } from "@qavvi/capsules/edgenet-swap";

const receipt = await lookupEdgenetSwap(
  "9ef57c1fbf749e065396b1ec809c642328590f18cc1a8a0d22f15a72d241f0f7",
);
console.log(receipt.slot, receipt.buyerTokenCredit, receipt.feeLamports);
```

A wallet should retain its own approved terms. The planning API takes independently confirmed addresses and public keys. It checks the test gate, the two funded System accounts and rent, classic SPL mint and associated account state, recent blockhash and fixed 10,000-lamport fee. It rejects delegated, frozen, closeable by third parties or noncanonical accounts, as well as mints with a live mint or freeze authority. It accepts positive decimal strings in base units and up to 1 test SOL. Planning discloses the public addresses and unsigned message to the RPC.

```js
import {
  planEdgenetSwap, inspectEdgenetSwapMessage,
  assembleEdgenetSwap, verifyEdgenetSwapSettlement,
} from "@qavvi/capsules/edgenet-swap";

export async function prepare({ buyer, seller, mint, buyerPublicKey, sellerPublicKey }) {
  const offer = { buyer, seller, mint, lamports: "1000000", tokenAmount: "1000000", decimals: 6 };
  const plan = await planEdgenetSwap({ ...offer, buyerPublicKey, sellerPublicKey });
  const terms = Object.freeze({ ...offer, blockhash: plan.terms.blockhash });
  const review = inspectEdgenetSwapMessage(plan.message, terms);
  return { terms, review, plan };
}

// Call after both wallets have explicitly approved and signed the same message.
export function assemble({ terms, review }, buyer, seller) {
  const wire = assembleEdgenetSwap({ terms, buyer, seller });
  const expected = { terms, wire: wire.slice(), transactionId: review.transactionId };
  return { wire, verify: () => verifyEdgenetSwapSettlement(expected) };
}
```

Each wallet must compare the message with its own expected terms and show both amounts, the mint, accounts, fee payer and fee before asking for approval. Check the pinned genesis, blockhash freshness and fee again before signing. The wire carries no genesis hash. Each wallet signs the complete message locally with its own raw 32-byte address as context and provides only `{ publicKey, signature }`. The SDK verifies both signatures and derives both canonical addresses using [SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/blob/74c50984158b8fd7271cd4af95e274aa9b0e96e7/proposals/0759-typed-transaction-signers.md).

Only the host can choose to simulate and submit. Both parties can release a fully signed transaction until it expires. Simulation discloses those bytes to the RPC. An execution failure can still cost the network fee. Check the original ID on an ambiguous result. Never automatically resubmit or sign a replacement. A missing finalized transaction raises `QAVVI_NOT_FINALIZED`.

## Reproduce the exchange with disposable test funds

The repository-only `node examples/solana/edgenet-swap-pilot.mjs` prints help. Adding `--send-on-edgenet` explicitly requests 0.01 test SOL from the pinned faucet and permits one setup and one swap using the fixed amounts above. Each transaction must pass simulation before its single submission. The pilot rejects wallet, amount and RPC overrides. No program deployment is needed.

Keys stay in memory and are discarded. The remaining test balances cannot be recovered. Keep the temporary attempt journal private. Only the completed `public.json` is intended for sharing. The bundled verifier pins the original example. For a new run, use the new transaction ID and your independently recorded terms.
