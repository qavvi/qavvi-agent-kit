# Qavvi Wallet

[Open Wallet](https://wallet.qavvi.xyz/) · [Open Explorer](https://wallet.qavvi.xyz/#payment) · [Integrate payments in your app](mainnet-payments.md)

## Send SOL on mainnet

**Solana mainnet** is the default. It moves real SOL. Use a connected Wallet Standard account that supports signing v0 transactions. Your wallet keeps its keys. Qavvi never needs your recovery phrase.

1. Select **Connect wallet** and choose your wallet and account. Confirm the network and the full recipient address with the recipient.
2. Enter the recipient and amount, then choose **Review payment**. The browser verifies the remote Intel TDX worker before encrypting the transfer for review. The worker checks the transfer and signs the review with ML-DSA-65.
3. Compare both addresses, amount, fee, total debit and remaining balance with your intent. Expand **Verified Capsule review** to inspect the worker fingerprint and receipt hash. If anything changes or expires, start a new review.
4. Choose **Confirm in wallet and send** only when ready to pay. The app simulates the payment. Check the details in your wallet before approving its Ed25519 signature. Record the transaction signature. If submission is uncertain, check it in Explorer before considering another payment.
5. Choose **Save an encrypted copy** on the payment screen. Keep `qavvi-payment.encrypted.json` private and store its unique passphrase of at least 12 characters separately. The archive contains the signed review and the wallet signature. Anyone holding both the archive and its passphrase could reconstruct and submit the signed transaction while its blockhash is valid. This file cannot restore your wallet.

Qavvi and the Solana RPC provider can see payment details during fee checks, simulation and submission. Anyone can read the on-chain payment. The post-quantum signature covers the review. Mainnet authorizes the transfer using the wallet’s Ed25519 signature.

## Check a mainnet payment

Enter a public wallet address in [Explorer](https://wallet.qavvi.xyz/#payment) for its finalized balance, or paste a transaction signature for a single v0 SOL payment. Explorer checks the wallet signature, instruction, fee and balance changes. It relies on the mainnet RPC for finality and account balances.

For a saved payment, select **Open saved payment** in Explorer and choose `qavvi-payment.encrypted.json`. Enter its passphrase. The browser opens and authenticates the archive locally and uses the embedded signature to check the exact finalized payment. This is a read-only check. An authenticated file alone does not establish settlement.

For older review-only files, paste the public transaction signature, select **Match an encrypted Capsule review** and open the saved review with its passphrase. The public transaction alone cannot show whether a worker reviewed it.

To repeat both checks without using Wallet Explorer, [verify the encrypted review and payment in the Agent Kit](mainnet-payments.md#verify-a-wallet-payment-from-the-terminal).

## Try Edgenet with test SOL

[Open the Edgenet wallet](https://wallet.qavvi.xyz/#wallet) · [Edgenet Explorer](https://wallet.qavvi.xyz/#explorer) · [Inspect a recorded transfer](https://wallet.qavvi.xyz/#explorer/6186a91e0b7999a67d817ffa98890e85d71b6afe996a3ba1b931ffd3645658fa)

Use test SOL only. This wallet uses a native ML-DSA-44 account on [Solana Edgenet](https://edgenet.solana.com/). The same account signs the transfer and pays the fee. An Edgenet payment is public. The test network can reset or prune records.

### Send a first test payment

1. Open the [Edgenet wallet](https://wallet.qavvi.xyz/#wallet) and choose **Create wallet**. Use a unique password of at least 12 characters. Qavvi cannot reset it.
2. Choose **Download backup**. Store the encrypted JSON file and password separately. The saved wallet belongs to this browser profile and site origin. To recover on another device, choose **Restore wallet** in a fresh profile and supply both. Never share either item.
3. Choose **Request test SOL**. The wallet requests 0.003 test SOL from the Edgenet faucet. If the faucet times out, refresh the balance before requesting more.
4. Use **Receive** in a second wallet to get its Edgenet address. A separate browser profile or device works. Verify the address with the recipient.
5. Choose **Send**, paste that address and enter `0.001`. Select **Check in verified hardware** for a Capsule review. Choose **Review transfer** and confirm the network, both addresses, the amount and the network fee.
6. Choose **Sign and send** only if everything matches. If you lose the connection, check the transaction ID in Explorer before considering another transfer.
7. With hardware review enabled, choose **Download private review** before leaving the confirmation. Choose **View in Explorer** to check the finalized transfer.

**Migrate** moves test SOL from an Ed25519 account to a new ML-DSA-44 address. The source signer must support signing an unsigned Edgenet transaction file and returning the signed bytes without broadcasting. Keep the source key in that signer. See the [migration guide](migration.md).

### What the Edgenet evidence establishes

**Public transfer.** At slot 614480, a restored wallet sent 1,000,000 lamports and paid 5,000 lamports in fees. The sender went from 3,000,000 to 1,995,000 lamports. The recipient went from zero to 1,000,000. Both accounts were disposable test wallets. Explorer retrieves the transaction, checks the signature and instruction, and compares the balance changes. Finality relies on the Edgenet RPC.

**Private hardware review.** The browser checks the exact native v2 message. A remote Intel TDX worker reviews the equivalent System transfer encoded in v0 format. The SDK ties the worker's challenge to the native message. [Review details](edgenet-review.md) include the separate native v2 worker candidate. The public receipt alone cannot establish a hardware review.

To recheck a saved proof, open the matching finalized transfer in Explorer, expand **Check a private hardware review** and select the private review JSON file. The browser fetches verification data and checks the file locally. This file links a private review to a specific public transfer. Keep it private. A wallet backup is a separate file used only for recovery.

### Verify Edgenet with the Agent Kit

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
