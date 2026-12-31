# Move test SOL to an ML-DSA-44 wallet

An existing Ed25519 wallet can fund a new ML-DSA-44 address on Edgenet. The old wallet signs a legacy transfer and pays that fee. A **separate native v2 transaction** spends from the new address and pays its fee under ML-DSA-44. Moving SOL leaves the original wallet's keys, other assets, approvals and program authorities unchanged.

The migration SDK reads the chain, creates an unsigned message and verifies a finalized transfer. Your wallet controls approval and submission. Use disposable Edgenet test assets. The SDK excludes mainnet transfers, SPL tokens, stake and full-balance sweeps.

## Check the cluster

```js
import {
  inspectMigrationReadiness,
  createMigrationChallenge,
  planSolMigration,
  verifySolMigrationSettlement,
} from "qavvi-agent-kit/solana/migration";

const ready = await inspectMigrationReadiness({ network: "edgenet" });
if (!ready.canPlan) throw new Error(ready.status);
const mainnet = await inspectMigrationReadiness({ network: "mainnet-beta" });
console.log(mainnet.status, mainnet.canPlan);
```

The standalone Capsules SDK uses `@qavvi/capsules/migration`. Both packages use fixed HTTPS RPC endpoints and pinned genesis hashes. A trusted `fetch` implementation is optional on the three asynchronous functions. Readiness checks the finalized slot, node version and zero-data rent reserve. Edgenet also checks ownership and activation of the temporary feature account `TxV2Dev111111111111111111111111111111111111`.

Mainnet returns `mainnet-feature-unpinned` with `canPlan: false` until a production feature gate has been independently pinned and supported in the SDK. Mainnet planning always throws in this release. A release date, software version or activation of the test feature cannot enable it.

## Prove control of the destination

Obtain the expected receiving address independently, for example from the receiving wallet's own display. A key and address supplied together by an untrusted page could both belong to someone else. Keep secret keys in their respective wallets. The receiving wallet adapter below must sign the raw challenge bytes with ML-DSA-44 using the supplied context and return a 2,420-byte signature.

```js
async function prepare({ source, destination, publicKey, signChallenge }) {
  const intent = {
    network: "edgenet",
    source,       // Base58 Ed25519 source
    destination,  // Independently confirmed base58 address
    publicKey,    // 1,312-byte ML-DSA-44 public key
    lamports: "2000000",
    maxFeeLamports: "5000",
  };
  const { challenge, context } = createMigrationChallenge(intent);
  const proof = await signChallenge(challenge.slice(), context.slice());
  return planSolMigration({ ...intent, challenge, proof });
}
```

The SDK rederives the canonical address and checks a fresh proof of key possession. The challenge binds `qavvi:sol-migration:v1`, genesis hash, source, destination, amount and fee cap in a UTF-8 JSON array, followed by an eight-byte little-endian timestamp in milliseconds and 32 random bytes. The context is the raw 32-byte receiving address. Generate a fresh challenge in your app for each plan. The proof expires after five minutes and grants no authority over the source wallet.

Planning checks both System Program accounts, rent reserves after fees and the network fee quote against the approved cap. The public RPC sees the addresses and unsigned payment message during planning. The challenge, proof and destination public key stay local to this SDK.

## Review and verify the transfer

Display the network, both addresses, amount, fee, remaining balances and fee payer for approval. Retain an independent copy of the plan. Pass a copy of `plan.message` to your Ed25519 wallet and check the returned signed message byte for byte. Confirm the Edgenet genesis hash, `plan.proofExpiresAt` and `plan.lastValidBlockHeight` before signing and sending. Request a fresh plan and approval if anything changes or expires. Typed arrays remain mutable even inside a frozen object.

Once the wallet has submitted the approved legacy transfer, use its base58 signature and the original plan.

```js
const receipt = await verifySolMigrationSettlement({ plan, signature });
console.log(receipt.slot, receipt.lamports, receipt.feeLamports);
```

Verification checks the Ed25519 signature locally, then looks up the exact transaction at finalized commitment on the pinned cluster. Finality relies on the RPC. If the lookup returns no transaction, the SDK throws `QAVVI_NOT_FINALIZED`. Recheck the same signature before taking any action. Never automatically resubmit the transfer.

## Check a saved transfer offline

This checkout adds `inspectSolMigrationSettlement` and `inspectSolMigrationPair` to the migration module. Capsules 0.38.0 predates both APIs.

Keep the original plan and wallet signature separately from the record. Save the `getTransaction` result with base64 transaction encoding as UTF-8 JSON, up to 32 KiB. Supply just the result bytes, without the surrounding JSON-RPC envelope. Preserve the original bytes because parsing and reserializing can hide duplicate keys or round numbers.

```js
import { inspectSolMigrationSettlement } from "qavvi-agent-kit/solana/migration";

const checked = inspectSolMigrationSettlement(resultBytes, { plan, signature });
console.log(checked.slot, checked.feeLamports, checked.finalized);
```

Both checks require the signed bytes, an execution slot at or after planning, the exact quoted fee and matching SOL balance changes. They reject conflicting transaction IDs, inconsistent success reports and unexpected effects such as token movements or inner instructions.

The offline check makes no network requests and always returns `finalized: false` on success. It verifies consistency with your plan. A saved record alone cannot prove which cluster executed the transfer, establish finality or repeat the destination ownership check.

A test migration finalized at Edgenet slot 555480. Edgenet can reset. See the [Edgenet pilot](../examples/solana/edgenet-pilot.mjs) for the subsequent ML-DSA-44 transaction and [Solana's signing guide](https://solana.com/upgrades/post-quantum-transaction-signing) for the network design.

## Link funding to a later payment

To check whether the funded address signed and paid for a later [native Edgenet transfer](edgenet.md), supply two saved result files in the format above. Keep the original funding plan, Ed25519 signature, approved payment terms, payment ID and exact signed v2 wire independently of those files. Each file can be up to 32 KiB.

```js
import { inspectSolMigrationPair } from "qavvi-agent-kit/solana/migration";

const pair = inspectSolMigrationPair(fundingBytes, paymentBytes, {
  funding: { plan, signature },
  native: { wire, transactionId, sender, recipient, lamports },
});
console.log(pair.funding.slot, pair.native.slot, pair.order);
console.log(pair.balanceChangeLamports, pair.finalized);
```

The inspector checks both signatures and both execution records offline. The funded address must match the native sender and fee payer. A payment in a later slot returns `later-slot`. Within one slot, the payment must have a higher transaction index (`later-index`). Zero is valid. Equal or reversed positions fail. A missing or null index in the same slot throws `QAVVI_ORDER_UNKNOWN`. Keep the two receipts separate until you can establish their order.

`balanceChangeLamports` is the payer's balance just before the payment minus its balance just after funding. A positive or negative difference can reflect intervening activity. Even a difference of `"0"` cannot identify which SOL was spent. The reported slots, indexes and balances come from the supplied records. The result always has `finalized: false` and cannot establish cluster identity or chain finality.
