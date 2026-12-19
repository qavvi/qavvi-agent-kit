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

Verification checks the Ed25519 signature locally, then checks the pinned cluster's finalized transaction, exact wire bytes, execution result, fee and account balance changes. Finality relies on the selected RPC. A `QAVVI_NOT_FINALIZED` result means that the RPC returned no finalized transaction. Recheck the same signature before taking any action. Never automatically resubmit the transfer.

A test migration finalized at Edgenet slot 555480. Edgenet can reset. See the [Edgenet pilot](../examples/solana/edgenet-pilot.mjs) for the subsequent ML-DSA-44 transaction and [Solana's signing guide](https://solana.com/upgrades/post-quantum-transaction-signing) for the network design.
