# Verify a completed mainnet payment

[Open the transaction on Solana Explorer](https://explorer.solana.com/tx/4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF) or [check the public audit in Wallet Explorer](https://wallet.qavvi.xyz/#payment/4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF).

A wallet sent **0.047729801 SOL** in a public transfer selected from a finalized Solana block. The RPC reported a 5,000 lamport fee. Qavvi audited the transfer afterwards. Neither party needs an account with Qavvi.

| Observation | Value |
| --- | --- |
| RPC block time | 2026-12-25 15:49:36 UTC |
| Hardware receipt time | 2026-12-25 15:51:34.713 UTC |
| [Block](https://explorer.solana.com/block/485853042) and zero-based transaction index | 485853042, index 7 |
| Message SHA-256 | `92d1671991b28d941a640878d7baa0d6ca1e8d8f79ae17946aa3019b7c5134bf` |
| [Public audit](audit.json) SHA-256 | `441c634e1ab332d2156638a23b6abe9997796fcf07f8ac4b0b95d8d53916f010` |

## Replay the checks

Use Node.js 24.22.1 on macOS or Linux in a clean directory.

```sh
npm install --ignore-scripts @qavvi/capsules@0.34.0
sig='4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF'
npx --no-install qavvi-public-payment inspect "$sig"
npx --no-install qavvi-public-payment verify "$sig" node_modules/@qavvi/capsules/examples/solana/public-payment/audit.json
```

Obtain the expected signature separately from any file you receive. Both commands read the network and print the public addresses, amount and signature. They cannot sign, submit, retry, or credit a payment. Verification uses current Intel collateral and can fail if it or transaction history is unavailable. The [archived RPC record](transaction.json) is for reproducibility. The live commands never substitute it for a fresh lookup.

1. The client checks the mainnet genesis hash and requests the finalized transaction. It verifies the Ed25519 signature over the exact v0 message, checks the System Program instruction and compares the fee and all three account balance changes. This format covers a single native SOL transfer between ordinary wallets.
2. The client checks [signature status](https://solana.com/developers/docs/rpc/http/getsignaturestatuses) and requires the signature exactly once in the [finalized block](https://solana.com/developers/docs/rpc/http/getblock). It compares the index if [getTransaction](https://solana.com/developers/docs/rpc/http/gettransaction) provides one. These are checks against a Solana RPC. They do not independently prove consensus.
3. For `verify`, the client also verifies the pinned Intel TDX measurements, ML-DSA-65 signatures and commitment against the exact message, sender, recipient and amount. The challenge is SHA-256 over UTF-8 encoded compact JSON of `["qavvi-public-payment-audit-v1", mainnetGenesis, signature, slot, blockhash, transactionIndex]`. The client supplies the block context. The enclave reviews the transfer and binds that challenge. It does not query Solana.

## Compare a separate provider

Run `node node_modules/@qavvi/capsules/examples/solana/public-payment/corroborate.mjs` to compare the archived transaction with [PublicNode](https://solana.publicnode.com/). This sends the fixed public signature and slot to PublicNode. It compares the exact signed bytes, absolute balances, fee, blockhash and transaction position. It accepts no other transaction. Both providers matched during the original replay. A matching response corroborates the RPC observation and cannot establish consensus on its own.

## Check the RPC reader offline

The published 0.34.0 package predates these response checks. In an Agent Kit checkout at this revision with dependencies installed, run the following tests without contacting either provider.

```sh
node --test tests/capsule-transaction-rpc.test.mjs tests/capsule-public-block.test.mjs tests/capsule-public-corroborate.test.mjs
```

The public audit checks the original UTF-8 responses for network identity, transaction, signature status and block. Duplicate fields anywhere in the JSON fail, including keys that match only after decoding escapes. Status and block `slot` numbers must be unsigned safe integers written without fractions or exponents. A block may omit its slot. The separate provider comparison checks the same response rules for its three requests and skips the status lookup.

Limits include the JSON-RPC envelope. Each response can nest 32 levels and use 32 KiB, except the signatures-only block, which can use 4 MiB. Before parsing a block the reader allows at most 65,536 opening braces, opening brackets and commas combined outside strings. This leaves room for the signature list while bounding the work for dense arrays of small values.

The tests use simulated responses. They check when the reader stops, without establishing fresh mainnet evidence or consensus finality.

## Audit a different transfer

```sh
npx --no-install qavvi-public-payment audit "$sig" new-audit.json
npx --no-install qavvi-public-payment verify "$sig" new-audit.json
```

Use a fresh file path. The audit creates a new review on sealed hardware after the network checks, with a fresh salt intended for disclosure. Only request it for a transaction you want to associate publicly with an audit. Never upload or publish private payment reviews, openings, passphrases or recovery archives. For an order that needs the original review, use the [private payment verification flow](../../../docs/mainnet-payments.md).

The wallet signed with Ed25519. ML-DSA-65 covers the later audit. This evidence does not show that the payer used Qavvi, that a review preceded the wallet signature, or that Solana used native post-quantum consensus. A repeated audit of the same payment is never another payment.

For an independent offline check of the archived transaction with [Solana Kit](https://github.com/anza-xyz/kit), run the following from the repository root. This checks the saved transaction and its signature. Live finality and Intel verification still require the steps above.

```sh
npm ci --prefix tests/interop/solana-kit --ignore-scripts
node --test tests/interop/solana-kit/public-payment.test.mjs
```
