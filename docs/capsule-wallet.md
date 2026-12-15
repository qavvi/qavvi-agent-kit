# Sign a reviewed Capsule with a Solana wallet

Use `signWithWallet` when a user has already selected a [Wallet Standard](https://github.com/wallet-standard/wallet-standard/blob/master/packages/core/base/src/wallet.ts) wallet and authorized an account. The adapter requests one [Solana transaction signature](https://github.com/anza-xyz/wallet-standard/blob/master/packages/core/features/src/signTransaction.ts) and verifies it against the exact message your worker reviewed. It returns signed wire bytes. Your app controls any later submission.

## Integrate

Follow the [Capsule guide](./solana-capsules.md) to configure a trusted policy, worker fingerprint, challenge issuer, RPC connection and confirmation UI. This example accepts those trusted values from the integration. The user chooses the original account object from `wallet.accounts`. Never pick the first account by default.

```ts
import { reviewSolanaTransaction, type TransactionPolicy, type SolanaTransport } from "@qavvi/capsules"
import { signWithWallet, type SignWithWalletOptions } from "@qavvi/capsules/wallet"

type SigningSession<P extends TransactionPolicy> =
  Omit<SignWithWalletOptions<P>, "capsule" | "opening">

export async function requestSignature<P extends TransactionPolicy>(
  session: SigningSession<P>,
  transport: SolanaTransport,
) {
  const { message, policy, challenge, workerPin, verifyHardware } = session
  const disclosure = await reviewSolanaTransaction({
    message, policy, challenge, workerPin, transport,
    ...(verifyHardware ? { verifyHardware } : {}),
  })
  return signWithWallet({ ...session, ...disclosure })
}
```

For Agent Kit imports, use `qavvi-agent-kit/solana` and `qavvi-agent-kit/solana/wallet`. The adapter has the same `connection`, `confirm`, `consume` and optional `verifyHardware` hooks as `signReviewedTransfer`. Supply `wallet` and `account` in place of the raw signing callback.

- Show the verified transaction in `confirm(review)`. Ask for explicit approval of the destination and amount, or the pool, input and minimum return. Format units using the verified mint decimals. Return `true` only for approval.
- In `consume(challenge, expiresAt)`, atomically claim the issued, unexpired challenge once. A declined wallet prompt or failed signature after the claim requires a fresh review. Never retry automatically.
- Pass the same trusted hardware verifier to review and signing when hardware evidence is required. Selecting a wallet alone provides no hardware attestation.

## Compatibility and boundaries

The adapter maps the pinned genesis hash to [mainnet, devnet or testnet](https://github.com/anza-xyz/wallet-standard/blob/master/packages/core/chains/src/index.ts). Your trusted RPC must report that hash. Private clusters are unsupported. Raydium swaps support mainnet and devnet only.

The wallet and account must advertise the matching chain and `solana:signTransaction` v1.0.0. The wallet must support the message version, either `"legacy"` or numeric `0`. Keep the selected account reference and signing method stable throughout the request. Replaced or disconnected accounts, sign-and-send-only wallets, multiple outputs and any message edits are rejected. The adapter never connects a wallet or invokes its sign-and-send feature.

The wallet sees the full transaction. Trust your wallet, app and RPC independently. The adapter checks the returned signature and message but cannot control what a wallet extension does internally. Treat signed bytes as sensitive since anyone holding them may submit them before the blockhash expires.
