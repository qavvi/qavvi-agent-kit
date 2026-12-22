# Verify a Vector authorization offline

Did the wallet authorize this exact swap? Did the same vault keep working after a key rotation? The Vector verifier checks signed instructions from the [Solana Quantum Readiness Challenges](https://solana.com/quantum/readiness-challenges). The examples use [Qavvi’s public devnet transactions](https://solana.com/quantum/readiness-challenges/u/96RTF7dN6HPrXEd6BnoDosPqaSgoGYCS35KGKjwzerYH).

The fee payer signed each Solana v1 transaction with Ed25519. A separate Vector program checks the post-quantum wallet authorizations inside those transactions. The verifier reports the two layers separately.

## Trace a vault payout and a change of authority

Use the [One-Time Vault and Q-Day Audit records](../examples/quantum-readiness/README.md) to follow a Winternitz payout and a Falcon-controlled test mint. The audit compares signed transactions with a snapshot of the program, token and multisig accounts. The snapshot comes from devnet RPC. You can repeat the reads without a wallet.

## Run the checks

Use this checkout with Node.js 22 or 24. After installing dependencies you can disconnect from the network. These commands read public data, require no signing keys and submit nothing. The public fixtures live in the repository. The npm release of `@qavvi/capsules` 0.30.1 predates this feature.

```sh
npm ci --ignore-scripts
d=tests/fixtures/vector
node cli/readiness.mjs "$d/06-swap.json" --wire-only
node cli/vector.mjs swap "$d/06-swap.json" \
  --state "$d/06-swap-prior.json" --policy "$d/06-swap-policy.json"
```

The [Raydium swap](https://explorer.solana.com/tx/2vgnz4zy1pyjqvpB3anprupHMDzvLtjyVHc14XP8JgecitYkyf5JCbJNwz6VKRyWXdqUAD1UaYELWgxgpWiLexJW?cluster=devnet) authorized 10,000,000 lamports of input and required at least 98,113 base units of the output token. The verifier checks the Falcon-512 signature and reconstructs the digest using the supplied prior nonce. It checks the account setup, wrapped SOL funding, Raydium CPMM pool and vaults, token accounts, trade limits and return of the wrapped SOL account balance to the wallet. The minimum is a signed constraint. Actual output requires separate execution evidence.

```sh
node cli/vector.mjs rotation "$d/07-airlock.json" "$d/08-rotation.json" \
  "$d/08-proof.json" --keys "$d/07-airlock-keys.json"
```

The rotation check follows a single Squads Smart Account vault through [a payment](https://explorer.solana.com/tx/5QgeCAf8zq9J4ADnc5rJFgui9aRXz6kkhxJYhMVkbdX4awRVs8tcihDKL3wpoLdMhaQQrbjiQBxA6MhyCP53ZWi6?cluster=devnet), [the XMSS to ML-DSA-44 change](https://explorer.solana.com/tx/4yfN9rmK3BRevQBLpfHhhcFrsA7A1PB7xFtCBSxMb57etP3cqWyxnTdZpHDCWM6yyKwnttV7dvxFZbD4b7jbw1ay?cluster=devnet) and [a second payment](https://explorer.solana.com/tx/hJuV5R8XPCdpekGnEHqKVJjA2degn2o8fPws6E5Tt8Kqji3dmqgJrLwG1HbSv2h5jAP2NM8atdY8Yq8jqzEZWj2?cluster=devnet). Both payment records name the same settings account, vault and two member wallets. The other member continues to use Falcon-512.

- `rotationBound: true` means the change matches the original XMSS signature using the first payment’s digest as the preceding nonce. This assumes the supplied records are consecutive for the rotating member.
- `paymentsBound: false` means the payment signatures check out against the digests in those records. The comparison lacks the full prior nonce history for both payments. Treat their recipients and amounts as decoded instructions.
- All Vector reports return `executionVerified: false` and `finalityVerified: false`. They cannot establish account history, transaction order, balances, inclusion or consensus.

## Choose the level of verification

| Command | SDK function | Required evidence |
| --- | --- | --- |
| `inspect TX` | `inspectVectorAuthorization` | Ed25519-signed v1 bytes with a supported Vector layout |
| `signatures TX --keys KEYS` | `verifyVectorSignatures` | The same bytes and trusted public keys to check the named digest |
| `verify TX --state STATE` | `verifyVectorAuthorization` | Prior state for each member to bind that digest to the instructions |
| `swap TX --state STATE --policy POLICY` | `verifyVectorSwap` | Prior state and the app’s expected accounts and trading limits |
| `rotation BEFORE CHANGE AFTER --keys KEYS` | `compareVectorRotation` | Three signed records and original public keys in signing order |

Pass a binary transaction or a `.json` base64 Solana transaction record to the CLI. The SDK functions take signed bytes as a `Uint8Array`. Import them from `qavvi-agent-kit/solana/vector` in this repository or `@qavvi/capsules/vector` in a local build made with `npm run capsules:pack`. The CLI prints JSON on success and returns exit code 2 on invalid input or a failed check. SDK functions throw on failure.

## Supply your own trusted inputs

Use an independent record of the wallet’s public keys and state. Never let an untrusted transaction supply its own expected keys, account addresses or spending limits. Keep private keys and seed phrases out of these files.

1. **Keys**. Supply a JSON array in signing order. Each entry has a base58 `vector` account, a `scheme` and a standard padded `publicKeyBase64`. The wire public keys are 897 bytes for Falcon-512, 41 bytes for XMSS and 1,312 bytes for ML-DSA-44.
2. **State**. Add the base58 32-byte `previousNonce` immediately preceding each member’s action. For XMSS, include the account’s `minimumLeaf` counter as an integer. The swap fixture assumes the previous successful transfer set the Falcon nonce. The rotation fixture assumes the preceding payment set the XMSS nonce. The tests compare those values to the earlier signed records.
3. **Policy**. Use the fields in [the swap policy](../tests/fixtures/vector/06-swap-policy.json). Pin the fee payer, wallet, pool, configuration, vaults, observation account and output mint. Use decimal strings for `maxInputLamports` and `minOutputUnits`. The input limit applies to the swap amount. Budget separately for fees and account funding.

This experimental profile targets the challenge deployment of [Vector](https://github.com/tiago18c/vector) on devnet. It supports one v1 fee payer, a fixed-input SOL swap on the specified Raydium deployment and a two-member Squads vault with single System transfers for the rotation comparison. It does not evaluate arbitrary programs, confirm freshness or approve payments. The instruction format follows the challenge starter’s Vector kit from Blueshift Labs Limited. See the [MIT notice](../vendor/vector/LICENSE).
