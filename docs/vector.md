# Verify a Vector authorization offline

Did the wallet authorize this exact swap? Did the same vault keep working after a key rotation? The Vector verifier checks signed instructions from the [Solana Quantum Readiness Challenges](https://solana.com/quantum/readiness-challenges). The examples use [Qavvi’s public devnet transactions](https://solana.com/quantum/readiness-challenges/u/96RTF7dN6HPrXEd6BnoDosPqaSgoGYCS35KGKjwzerYH).

The fee payer signed each Solana v1 transaction with Ed25519. A separate Vector program checks the post-quantum wallet authorizations inside those transactions. The verifier reports the two layers separately.

## Trace a vault payout and a change of authority

Use the [One-Time Vault and Q-Day Audit records](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/quantum-readiness/README.md) to follow a Winternitz payout and a Falcon-controlled test mint. The audit compares signed transactions with a snapshot of the program, token and multisig accounts. The snapshot comes from devnet RPC. You can repeat the reads without a wallet.

## Run the checks

Capsules 0.37.0 includes the experimental Vector devnet verifier. Install the SDK with Node.js 24 and replay the included swap offline. The commands require no signing keys and submit nothing.

```sh
npm install @qavvi/capsules@0.37.0
sdk=node_modules/@qavvi/capsules
record="$sdk/examples/quantum-readiness/evidence/rpc/06-swap.json"
pins="$sdk/tests/fixtures/vector"
npx --no-install qavvi-vector swap "$record" \
  --state "$pins/06-swap-prior.json" --policy "$pins/06-swap-policy.json"
```

The remaining commands use the [Agent Kit checkout](https://github.com/qavvi/qavvi-agent-kit) for the complete fixture set, including rotation and history checks. From the root of the checkout, run the following commands.

```sh
npm ci --ignore-scripts
d=tests/fixtures/vector
node cli/readiness.mjs "$d/06-swap.json" --wire-only
node cli/vector.mjs swap "$d/06-swap.json" \
  --state "$d/06-swap-prior.json" --policy "$d/06-swap-policy.json"
```

The [Raydium swap](https://explorer.solana.com/tx/2vgnz4zy1pyjqvpB3anprupHMDzvLtjyVHc14XP8JgecitYkyf5JCbJNwz6VKRyWXdqUAD1UaYELWgxgpWiLexJW?cluster=devnet) authorized 10,000,000 lamports of input and required at least 98,113 base units of the output token. The verifier checks the Falcon-512 signature and reconstructs the digest using the supplied prior nonce. It checks the account setup, wrapped SOL funding, Raydium CPMM pool and vaults, token accounts, trade limits and return of the wrapped SOL account balance to the wallet. The minimum is a signed constraint. Actual output requires separate execution evidence. [Reconcile the observed swap output](vector-settlement.md) against the signed minimum.

```sh
node cli/vector.mjs rotation "$d/07-airlock.json" "$d/08-rotation.json" \
  "$d/08-proof.json" --keys "$d/07-airlock-keys.json"
```

The rotation check follows a single Squads Smart Account vault through [a payment](https://explorer.solana.com/tx/5QgeCAf8zq9J4ADnc5rJFgui9aRXz6kkhxJYhMVkbdX4awRVs8tcihDKL3wpoLdMhaQQrbjiQBxA6MhyCP53ZWi6?cluster=devnet), [the XMSS to ML-DSA-44 change](https://explorer.solana.com/tx/4yfN9rmK3BRevQBLpfHhhcFrsA7A1PB7xFtCBSxMb57etP3cqWyxnTdZpHDCWM6yyKwnttV7dvxFZbD4b7jbw1ay?cluster=devnet) and [a second payment](https://explorer.solana.com/tx/hJuV5R8XPCdpekGnEHqKVJjA2degn2o8fPws6E5Tt8Kqji3dmqgJrLwG1HbSv2h5jAP2NM8atdY8Yq8jqzEZWj2?cluster=devnet). Both payment records name the same settings account, vault and two member wallets. The other member continues to use Falcon-512.

- `rotationBound: true` means the change matches the original XMSS signature using the first payment’s digest as the preceding nonce. This assumes the supplied records are consecutive for the rotating member.
- `paymentsBound: false` means the payment signatures check out against the digests in those records. The comparison lacks the full prior nonce history for both payments. Treat their recipients and amounts as decoded instructions.
- All Vector reports return `executionVerified: false` and `finalityVerified: false`. They cannot establish account history, transaction order, balances, inclusion or consensus.

## Measure compute in a Vector transaction

Use a successful Solana v1 `getTransaction` result with base64 encoding, an explicit compute limit and complete runtime logs. In the SDK, call `inspectVectorCompute(record)` from `@qavvi/capsules/vector`. For a budget with headroom across multiple transactions, use the [compute toolkit](quantum.md). The CLI also supports a compute ceiling for regression tests.

```sh
d=examples/quantum-readiness/evidence/rpc
node cli/vector.mjs compute "$d/02-transfer.json"
node cli/vector.mjs compute "$d/06-swap.json" --max-cu 240000
```

When passing a JavaScript object, supply the slot, version, transaction and metadata directly on the record. Include `meta.err: null`, `meta.computeUnitsConsumed` and every entry in `meta.logMessages`. The profiler reads each log by index. Inherited values cannot fill gaps in the record.

The first transfer used 167,950 CU. Falcon verification consumed 163,298 CU, Vector Advance used 1,171 CU and Passthrough used 3,481 CU. Each stage includes nested calls. The swap report counts the token and Raydium calls inside their parent instructions only once.

The command exits with 0 on success, 1 when the observed total exceeds the specified ceiling and 2 on invalid input. A ceiling failure still prints the complete JSON report. The signed limit sets the budget. The RPC supplies the actual cost.

The profiler checks the fee payer signature, instruction layout, runtime log order, remaining budget and total. The RPC can misreport execution. Use the separate authorization checks with pinned prior state before trusting the instructions. Profiling alone establishes neither payment settlement nor consensus finality.

## Bind both payments across a key rotation

For a new integration, capture the member states **before** they sign. Run the following check on [offline interoperability fixtures](https://github.com/qavvi/qavvi-agent-kit/tree/main/tests/fixtures/vector-history). These four records use throwaway keys and an invalid blockhash. They were generated with the vendored Vector Kit, never broadcast and are separate from Qavvi’s devnet history.

```sh
h=tests/fixtures/vector-history
node cli/vector.mjs history "$h/swap.json" "$h/before.json" \
  "$h/change.json" "$h/after.json" --state "$h/state.json" --policy "$h/policy.json"
```

The checker requires both signatures on each vault payment, the XMSS authorization for the replacement key and the exact Squads settings, vault, recipient and lamports for each transfer. It follows the original Falcon account from the authorized swap to the first payment. Both members use the first payment digest as their next nonce. Only XMSS participates in the migration. Falcon keeps the first payment digest for the second payment. The migrated member signs the second payment with the authorized ML-DSA-44 key and a fresh nonce.

To check just the three vault records, omit the swap, pin Falcon’s nonce immediately before the first payment and supply only the `rotation` object from [the policy](https://github.com/qavvi/qavvi-agent-kit/blob/main/tests/fixtures/vector-history/policy.json). Both forms reject missing checkpoints. A result with `paymentsBound: true` and `policyMatched: true` verifies the instructions against your assumptions. The state observations, execution, ordering and consensus remain unverified.

### Capture the three checkpoints

Use a trusted source for each [state entry](https://github.com/qavvi/qavvi-agent-kit/blob/main/tests/fixtures/vector-history/state.json). Save the observations with their slots and independently pin your public keys, prior states and intended payments. Never use an untrusted record as its own policy.

1. **falcon** holds the Falcon-512 wire public key and prior nonce before the first operation. Capture the public key separately because the on-chain account stores it in prepared form.
2. **xmss** holds the XMSS state and minimum leaf before the first payment.
3. **replacement** holds the same Vector address, the ML-DSA-44 key and its new nonce after migration and before the second payment.

For either of the last two entries, save the base64 [getAccountInfo](https://solana.com/docs/rpc/http/getaccountinfo) response for the rotating member, then extract the public checkpoint offline. Use the Vector address, distinct from its system wallet address.

```sh
node cli/vector.mjs checkpoint "$VECTOR_ADDRESS" account.json
```

The reader validates account owner, address derivation, bumps, layout and initialization. It trusts the RPC observation and does not authenticate the RPC server, capture time or membership. Save it before another authorization changes the nonce.

The CLI accepts a bare account result or one response containing `result`. An RPC error or a second top-level `context` or `value` beside `result` makes the file invalid. Pass only the bare result to the SDK. Supply the account fields and both base64 array entries as the object's own enumerable data. The reader ignores inherited defaults and unrelated fields such as `rentEpoch`. Omit `value.space` or supply the exact byte length as an integer or decimal string. Use a positive safe integer for `context.slot`.

### Check when the account was observed

A snapshot taken after a payment can still show the original migration slot inside the account. To reject late or stale reads, choose bounds from an independent record of the operation. This checkout adds an optional check on the RPC's reported `context.slot`. Both endpoints count. Set them equal to require a single slot.

```sh
node cli/vector.mjs checkpoint "$VECTOR_ADDRESS" account.json \
  --first-slot 535978563 --last-slot 535978581
```

```js
import { readVectorCheckpointInWindow } from "qavvi-agent-kit/solana/vector";

const checkpoint = readVectorCheckpointInWindow(result, vectorAddress, {
  firstSlot: 535978563,
  lastSlot: 535978581,
});
```

Use `@qavvi/capsules/vector` with a build that exports this function. The original two-argument `readVectorCheckpoint` performs no slot range check. Supply both bounds as positive safe integers. The CLI requires decimal digits without leading zeros. Out-of-range observations fail with exit code 2 and no checkpoint. A successful check returns the same prior-state fields as before.

The example allows only slots strictly between the recorded migration at 535978562 and payment at 535978582. The later devnet observation at 535992255 fails this check. A slot range cannot authenticate the RPC, establish the order of changes within a slot or prove there was no intervening update.

The public devnet archive lacks the two pre-payment snapshots for the rotating member. [Vector initialization and migration](https://github.com/tiago18c/vector/blob/01ff26a2e534227039ebb5707552da252cf146d4/programs/vector/src/instructions/mod.rs) use the account seed and a [parent bank hash from SlotHashes](https://solana.com/developers/docs/core/accounts/account-types) for a fresh nonce. A transaction blockhash cannot substitute. Qavvi’s [later snapshot](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/quantum-readiness/evidence/10-snapshot.json) already contains the second payment’s digest. Use the narrower comparison above for these historical records.

## Choose the level of verification

| Command | SDK function | Required evidence |
| --- | --- | --- |
| `inspect TX` | `inspectVectorAuthorization` | Ed25519-signed v1 bytes with a supported Vector layout |
| `signatures TX --keys KEYS` | `verifyVectorSignatures` | The same bytes and trusted public keys to check the named digest |
| `verify TX --state STATE` | `verifyVectorAuthorization` | Prior state for each member to bind that digest to the instructions |
| `swap TX --state STATE --policy POLICY` | `verifyVectorSwap` | Prior state and the app’s expected accounts and trading limits |
| `rotation BEFORE CHANGE AFTER --keys KEYS` | `compareVectorRotation` | Three signed records and original public keys in signing order |
| `checkpoint ADDRESS ACCOUNT` | `readVectorCheckpoint` | Trusted XMSS or ML-DSA account observation and expected Vector address |
| `checkpoint ADDRESS ACCOUNT --first-slot N --last-slot M` | `readVectorCheckpointInWindow` | The same inputs and independent bounds on the reported observation slot |
| `history BEFORE CHANGE AFTER --state STATE --policy POLICY` | `verifyVectorRotation` | Three signed records, checkpoints and exact vault payment policy |
| `history SWAP BEFORE CHANGE AFTER --state STATE --policy POLICY` | `verifyVectorHistory` | Four signed records, checkpoints and both swap and rotation policies |

Pass a binary transaction or a `.json` base64 Solana transaction record to the CLI. The transaction functions take signed bytes as a `Uint8Array`. For `readVectorCheckpoint(result, expectedVector)`, pass the RPC response’s `result` and the independently pinned address. Import them from `qavvi-agent-kit/solana/vector` in this repository or `@qavvi/capsules/vector` in an app with the SDK installed. The CLI prints JSON on success and returns exit code 2 on invalid input or a failed check. SDK functions throw on failure.

## Supply your own trusted inputs

The CLI applies the [saved record checks](readiness.md#read-a-saved-result-without-losing-precision) to each transaction JSON file, including `compute` and each input to `history`. If present, `signature` and `transactionId` must each match the signed transaction. Account checkpoints, key lists, prior state and policy use separate formats.

Use an independent record of the wallet’s public keys and state. Never let an untrusted transaction supply its own expected keys, account addresses or spending limits. Keep private keys and seed phrases out of these files.

Each key, state or policy file can contain up to 32 KiB in `qavvi-vector` and `qavvi-vector-settlement`. The `checkpoint` account file and each `qavvi-quantum verify` state or policy file can contain up to 64 KiB. Use regular UTF-8 JSON files with at most 32 nested objects or arrays.

Each object must have unique field names after JSON escapes are decoded. Two values for the same spending limit make the file invalid even if the last one matches the transaction. Write numeric `minimumLeaf`, `slot` and `space` values as unsigned safe integers without a sign, exponent or fraction. The CLI checks the original bytes. An SDK call with an already parsed object cannot detect discarded fields or rounded numbers.

1. **Keys**. Supply a JSON array in signing order. Each entry has a base58 `vector` account, a `scheme` and a standard padded `publicKeyBase64`. The wire public keys are 897 bytes for Falcon-512, 41 bytes for XMSS and 1,312 bytes for ML-DSA-44.
2. **State**. Add the base58 32-byte `previousNonce` immediately preceding each member’s action. For XMSS, include the account’s `minimumLeaf` counter as an integer. The swap fixture assumes the previous successful transfer set the Falcon nonce. The rotation fixture assumes the preceding payment set the XMSS nonce. The tests compare those values to the earlier signed records.
3. **Policy**. Use the fields in [the swap policy](../tests/fixtures/vector/06-swap-policy.json). Pin the fee payer, wallet, pool, configuration, vaults, observation account and output mint. Use decimal strings for `maxInputLamports` and `minOutputUnits`. The input limit applies to the swap amount. Budget separately for fees and account funding.

This experimental profile targets the challenge deployment of [Vector](https://github.com/tiago18c/vector) on devnet. It supports one v1 fee payer, a fixed-input SOL swap on the specified Raydium deployment and a two-member Squads vault with single System transfers for the rotation comparison. It does not evaluate arbitrary programs, confirm freshness or approve payments. The instruction format follows the challenge starter’s Vector kit from Blueshift Labs Limited. See the [MIT notice](../vendor/vector/LICENSE).
