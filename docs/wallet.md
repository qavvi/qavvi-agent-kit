# Qavvi Wallet on Solana Edgenet

[Open Wallet](https://wallet.qavvi.xyz/) · [Open Explorer](https://wallet.qavvi.xyz/explorer) · [Inspect a finalized transfer](https://wallet.qavvi.xyz/#explorer/6186a91e0b7999a67d817ffa98890e85d71b6afe996a3ba1b931ffd3645658fa)

Use test SOL only. This wallet uses a native ML-DSA-44 account on [Solana Edgenet](https://edgenet.solana.com/). The same account signs the transfer and pays the fee. An Edgenet payment is public. The test network can reset or prune records.

## Send a first payment

1. Open [wallet.qavvi.xyz](https://wallet.qavvi.xyz/) and choose **Create wallet**. Use a unique password of at least 12 characters. Qavvi cannot reset it.
2. Choose **Download backup**. Store the encrypted JSON file and password separately. The saved wallet belongs to this browser profile and site origin. To recover on another device, choose **Restore wallet** in a fresh profile and supply both. Never share either item.
3. Choose **Request test SOL**. The wallet requests 0.003 test SOL from the Edgenet faucet. If the faucet times out, refresh the balance before requesting more.
4. Use **Receive** in a second wallet to get its Edgenet address. A separate browser profile or device works. Verify the address with the recipient.
5. Choose **Send**, paste that address and enter `0.001`. Select **Check in verified hardware** for a Capsule review. Choose **Review transfer** and confirm the network, both addresses, the amount and the network fee.
6. Choose **Sign and send** only if everything matches. If you lose the connection, check the transaction ID in Explorer before considering another transfer.
7. With hardware review enabled, choose **Download private review** before leaving the confirmation. Choose **View in Explorer** to check the finalized transfer.

**Migrate** moves test SOL from an Ed25519 account to a new ML-DSA-44 address. The source signer must support signing an unsigned Edgenet transaction file and returning the signed bytes without broadcasting. Keep the source key in that signer. See the [migration guide](migration.md).

## What the evidence establishes

**Public transfer.** At slot 614480, a restored wallet sent 1,000,000 lamports and paid 5,000 lamports in fees. The sender went from 3,000,000 to 1,995,000 lamports. The recipient went from zero to 1,000,000. Both accounts were disposable test wallets. Explorer retrieves the transaction, checks the signature and instruction, and compares the balance changes. Finality relies on the Edgenet RPC.

**Private hardware review.** The browser checks the exact native v2 message. A remote Intel TDX worker reviews the equivalent System transfer encoded in v0 format. The SDK ties the worker's challenge to the native message. [Review details](edgenet-review.md) include the separate native v2 worker candidate. The public receipt alone cannot establish a hardware review.

To recheck a saved proof, open the matching finalized transfer in Explorer, expand **Check a private hardware review** and select the private review JSON file. The browser fetches verification data and checks the file locally. This file links a private review to a specific public transfer. Keep it private. A wallet backup is a separate file used only for recovery.

## Verify with the Agent Kit

From a checkout of this repository with Node.js 24.22.1 or later and its dependencies installed, run the read-only verifier. Compare the printed accounts, amount and fee to what you expected. No wallet is needed.

```sh
id=6186a91e0b7999a67d817ffa98890e85d71b6afe996a3ba1b931ffd3645658fa
node examples/solana/verify-wallet-transfer.mjs "$id"
```

For your own payment, replace the ID and supply the matching local private review as a second argument. Verification checks the payment first, then the worker signature, measurements and binding to the signed message. A failed private check exits nonzero even if settlement succeeded.

```sh
node examples/solana/verify-wallet-transfer.mjs "$id" ./my-private-review.json
```

The [two-signer swap example](edgenet-swap.md) has a separate verifier. It used a direct exchange between controlled wallets with a test token. There is no liquidity pool in this example.
