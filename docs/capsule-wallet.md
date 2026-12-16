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

## Limit network fees and simulate before signing

By default, `signWithWallet` checks the chain, accounts and blockhash without sending the transaction bytes to an RPC. To enforce a separate network fee limit, set `preflight.maxFeeLamports` to a positive decimal string. This caps the fee in lamports even for SPL transfers and swaps. Keep the transfer amount, token limits and swap minimum in the reviewed policy.

**Ask before sharing.** A fee check sends the complete message to your RPC. Simulation also sends the complete unsigned transaction. Both disclose pre-signing details such as addresses, amounts, program instructions and swap terms. Base64 is readable. Use an RPC you trust with this information. Tell the user which operator will receive the two checks and get permission in `allowDisclosure`. Returning anything other than `true` stops the request before either check. Signing still requires separate approval in `confirm`.

This example wraps a configured signing session. Supply the RPC and both prompts from your wallet app. Use its trusted RPC for the same cluster as `session.connection`. Never take these settings from the transaction, a shared review or an untrusted site.

```ts
import {
  signWithWallet,
  type SignWithWalletOptions,
  type WalletPreflight,
  type WalletReview,
} from "@qavvi/capsules/wallet"
import type { TransactionPolicy } from "@qavvi/capsules"

export function signWithFeeLimit<P extends TransactionPolicy>(
  session: Omit<SignWithWalletOptions<P>, "preflight" | "confirm">,
  rpc: WalletPreflight<P>["rpc"],
  askToShare: WalletPreflight<P>["allowDisclosure"],
  askToSign: (review: WalletReview<P>, feeLabel: string) => Promise<boolean>,
) {
  return signWithWallet({
    ...session,
    preflight: {
      rpc,
      maxFeeLamports: "6000",
      simulate: true,
      allowDisclosure: askToShare,
    },
    confirm(review) {
      const check = review.preflight
      if (!check?.simulated) return false
      const label = `Network fee ${check.feeLamports} lamports (limit ${check.maxFeeLamports})`
      return askToSign(review, label)
    },
  })
}
```

Show the exact fee alongside the verified recipient and amount or swap terms. The example limit is an app setting. For fee checks alone, omit `simulate` and check that `review.preflight` exists instead of requiring `simulated`.

### RPC callback

Implement `rpc(method, params)` with a bounded timeout. Match the response ID and return only the parsed JSON-RPC `result`. Reject errors, redirects and oversized replies. The adapter supplies the params. It never chooses a fallback RPC or broadcasts a transaction.

1. `getGenesisHash` must match the trusted cluster. [isBlockhashValid](https://solana.com/docs/rpc/http/isblockhashvalid) must confirm the original blockhash.
2. [getFeeForMessage](https://solana.com/docs/rpc/http/getfeeformessage) receives the verified message. A missing, null, unsafe, nonpositive or over-limit fee stops signing.
3. If enabled, [simulateTransaction](https://solana.com/docs/rpc/http/simulatetransaction) receives the same message with one empty signature slot. The adapter requires `err: null` and no blockhash replacement. A reported simulation fee must match the independent quote. [Older RPC formats](https://github.com/anza-xyz/agave/blob/v2.3.13/rpc-client-types/src/response.rs#L366-L375) that omit the fee must report positive compute units. A null fee always stops signing.

All contextual checks use confirmed state and reject missing or regressing slots. After approval and the one-use challenge claim, the adapter repeats the selected checks immediately before requesting the wallet signature. **Any fee change**, including a lower quote, requires a new review. A failure after the claim leaves that challenge spent.

These checks depend on the RPC’s answers. The worker does not sign the fee or simulation, and a successful simulation cannot guarantee execution or final cost. The wallet adapter returns signed bytes only.

## Compatibility and boundaries

The adapter maps the pinned genesis hash to [mainnet, devnet or testnet](https://github.com/anza-xyz/wallet-standard/blob/master/packages/core/chains/src/index.ts). Your trusted RPC must report that hash. Private clusters are unsupported. Raydium swaps support mainnet and devnet only.

The wallet and account must advertise the matching chain and `solana:signTransaction` v1.0.0. The wallet must support the message version, either `"legacy"` or numeric `0`. Keep the selected account reference and signing method stable throughout the request. Replaced or disconnected accounts, sign-and-send-only wallets, multiple outputs and any message edits are rejected. The adapter never connects a wallet or invokes its sign-and-send feature.

The wallet sees the full transaction. Trust your wallet, app and RPC independently. The adapter checks the returned signature and message but cannot control what a wallet extension does internally. Treat signed bytes as sensitive since anyone holding them may submit them before the blockhash expires.
