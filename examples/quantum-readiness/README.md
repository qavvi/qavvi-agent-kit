# Qavvi on Solana devnet

**[10/10 on Solana’s Quantum Readiness Challenges](https://solana.com/quantum/readiness-challenges/u/Qavvi)**

Replay the signed transactions below or [build the three signature verifiers](verifiers/README.md). The examples use test assets. An Ed25519 fee payer submitted the transactions, and Solana programs checked the post-quantum signatures.

[Qavvi’s challenge profile](https://solana.com/quantum/readiness-challenges/u/96RTF7dN6HPrXEd6BnoDosPqaSgoGYCS35KGKjwzerYH) · [One-Time Vault](src/one-time/README.md) · [Q-Day Audit](src/qday/README.md) · [Build the program](vault-program/README.md)

## Can the same vault pay twice?

The [vault program](https://explorer.solana.com/address/4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi?cluster=devnet) checks a Winternitz one-time signature that binds the vault to its recipient. It [paid 0.00075 devnet SOL](https://explorer.solana.com/tx/21au6QwreeGceALVwMx9MwVc3K7Lmg9MX38LwxwZfcwNJxrMkj9skMtYeDimfbeP3KsN6YtJJUxxZRHUfoshW1nC?cluster=devnet) and kept a [spent record](https://explorer.solana.com/address/3hp4SSJLuaZkgtqwM6oYcX5anYkv6Q7TQxDYEw58hbgQ?cluster=devnet) at the same address. The program rejected a wrong recipient, replay, replay after a refill and reopening in [simulations](evidence/03-vault-preflight.json). The [follow-up checks](evidence/03-vault-checks.json) repeated the last three after the payment finalized.

## Who can change the rules?

The Q-Day Audit checks more than the signature on a payout. A program upgrade could change the payout rules. The audit reads the deployed bytes and identifies the account that can replace them.

| Authority | Evidence at devnet slot 535,992,255 |
| --- | --- |
| Program upgrades | The builder [transferred upgrade authority](https://explorer.solana.com/tx/4mCqroJuyRE9tWmSGS3XYiQev2UhNHSd1zfE774xbHiWz2hqG35qm1VjcodZ51FwZU3c4xRBgg9HTRATtrj5pJcR?cluster=devnet) to the [Falcon-512 Vector wallet](https://explorer.solana.com/address/EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2?cluster=devnet). |
| Minting | The same wallet [authorized one indivisible unit](https://explorer.solana.com/tx/4sk8Fq56142nosR1QuVRCoebrENmv7CCGBY2DEK486T18RKTatJpVLKtL8LfHpPzh4ZYo7sVwxteUjX9LCMs1xZe?cluster=devnet) of a [dedicated devnet test mint](https://explorer.solana.com/address/1V7iu58VGE5umh3dRE5RyccQLsVjhx8XUQxYYjbbJyS?cluster=devnet). This mint is separate from $QAVVI. |
| Freezing | The [mint creation](https://explorer.solana.com/tx/2MX2ciPXizYsfkPJEXFHBbifji6jQui3eW2rWqPEZ7bjqGKW141porqnD9KWzSpdByXMoZ6HRBUgozy3UGMRHy2p?cluster=devnet) set no freeze authority. |
| Treasury | Both members of the [devnet Squads vault](https://explorer.solana.com/address/41jogcxqNGBM4i2CTNxds2bBWqFKWVWu5EBwKFaNDtVK?cluster=devnet) must sign. The members use Falcon-512 and ML-DSA-44. The settings have no separate authority. |

The Ed25519 builder paid all network fees. It also authorized the initial deployment and handover. The audit covers this devnet application. It does not establish native post-quantum fee payment, validator consensus or security of mainnet funds. The program and libraries are experimental and unaudited.

## Benchmark a First Vector transfer

[Solana’s Challenge 2 board](https://solana.com/quantum/readiness-challenges/boards?challenge=2) scores the entire successful transfer on devnet. Each score comes from `meta.computeUnitsConsumed`. A tie goes to the earlier submission.

Qavvi improved from [167,950 CU](https://explorer.solana.com/tx/2AWdikqo21yLzR3EKKtgoXH97jMTEsqAdqh8JQiENkTodjPkUDpegc5Jbxr2bzorTGdZy5Ux6WfvqvYSzhxp4uVP?cluster=devnet) to [167,059 CU](https://explorer.solana.com/tx/2hkuVcPCQjJMnivH5o33KPxS1N7DtSzj1WF6rfChXBgBjJ5HknTq9ecbAUfCaeRL5ZXqy2XVpUQ7RZK2ZeMe5bX?cluster=devnet). The two local batches measured 160,000 and 144,000 transfers. Their minimums were 167,077 and 167,059 CU. The [recorded transaction](benchmarks/first-vector-536145689.json) includes the batch summaries and the finalized devnet RPC response. Only the landed transaction counts on the board.

Anyone can verify the two receipts without a wallet. Run these commands in `examples/quantum-readiness`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun src/bench.ts verify 2hkuVcPCQjJMnivH5o33KPxS1N7DtSzj1WF6rfChXBgBjJ5HknTq9ecbAUfCaeRL5ZXqy2XVpUQ7RZK2ZeMe5bX
bun src/bench.ts verify 2AWdikqo21yLzR3EKKtgoXH97jMTEsqAdqh8JQiENkTodjPkUDpegc5Jbxr2bzorTGdZy5Ux6WfvqvYSzhxp4uVP
```

The verifier checks the Ed25519 fee payer, Falcon-512 signature, instruction order, inner System transfer, and the 1,000,000 lamport increase at Qavvi’s assigned target. Solana’s RPC provides the transaction status, balance changes, program logs and CU. The checks cover Qavvi’s specific transfer and rely on the RPC for finality.

### Run a benchmark

The local batch reports its minimum, median, 95th percentile and the number of completed transfers strictly below the score at the start of the run. The median uses the middle value or the mean of the two middle values. The 95th percentile uses the nearest rank across all completed simulations. The leaderboard counts only an accepted transaction.

The runner measures each candidate with the full local budget. It requests the selected transfer's measured CU plus 10% rounded up, capped at 1,400,000 CU. Devnet must reproduce the same consumption and transfer with the final signed budget before submission. Lowering the requested limit alone does not improve the score. [Inspect costs by instruction](../../docs/vector.md#measure-compute-in-a-vector-transaction).

These commands require Qavvi’s dedicated devnet signers. Use only test funds. The final two arguments set the maximum sample count and number of local workers. Each worker returns its measured results after seven minutes at most. The summary shows the actual number of completed simulations.

* `bun src/bench.ts run 256 1` signs valid transfers locally, measures each in LiteSVM against the deployed programs and checks the best result with Solana’s devnet simulation API. It never broadcasts a payment.
* `bun src/bench.ts first 256 1` also sends one transfer if the result beats the current leader and Qavvi’s score.
* `bun src/bench.ts improve 256 1` also sends one transfer if the result beats Qavvi’s score. It can finish below first place.

A send spends 0.001 devnet SOL at the challenge target and pays a network fee. The target has no recovery key. The [challenge rules](https://solana.com/quantum/readiness-challenges/challenge/2) allow repeat submissions at least 60 seconds apart. A confirmed send advances the Vector nonce. Discard the other candidates.

The runner uses the existing Vector kit for signing. It refreshes the fee payer’s blockhash for the selected instructions and checks signatures during simulation. Before sending, it checks the compute count, the transfer, the expiry window and the exact signed bytes again. Once finalized, it verifies the receipt and submits only the public signature to the judge. Local minimums describe individual runs. They do not predict the cost of an arbitrary transfer.

Run summaries and receipts stay in the ignored `.first-vector/` directory. If `pending.json` exists, look up its signature with `verify` and check the board before doing anything else. If the transaction finalized but the judge missed it, run `bun src/bench.ts resume`. This rechecks the payment and reports its existing signature if it improves the score. It cannot send another payment. Archive the pending record only after reconciling the result. The original challenge receipts stay in `evidence/`.

## Verify it yourself

From the repository root, use Node.js 22 or 24. No wallet or private files are needed. After installation the tests run offline.

```sh
npm ci --ignore-scripts
node --test tests/quantum-readiness.test.mjs
```

The [tests](../../tests/quantum-readiness.test.mjs) rebuild the 10,976-byte program from signed deployment writes. They compare its SHA-256 hash and the [archived ProgramData](evidence/10-snapshot.json) with the [reproducible Rust build](vault-program/README.md). They also check the Winternitz payment and bind the Falcon mint instruction to the nonce from the earlier multisig payment.

For the full account checks use Bun 1.5.0 in this directory.

```sh
cd examples/quantum-readiness
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run test
bun src/qday/export.ts --offline
```

To compare all 31 records with Solana devnet and check current permissions, reconnect to the network and run the following read-only commands. The vault verifier also simulates rejected attempts without sending transactions.

```sh
bun run recheck
bun src/check-verifiers.ts
bun src/one-time/verify.ts 4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi
bun src/qday/export.ts --live
```

Signatures and recorded instructions can be verified locally. Slots, execution results, balances and current authority data rely on RPC responses. The live checks depend on RPC history retention, current program state and sufficient devnet funds for simulations. None of these commands independently proves consensus finality.

## Public records

The first nine records cover registration, a Vector transfer, a Raydium swap and payments from the same Squads vault before and after a key rotation. The next eleven records cover the test mint, returning the swap proceeds to the builder for rent, the program deployment, the payout and the change of upgrade authority. The final eleven cover three more program deployments, two Falcon payments in one transaction, ML-DSA key preparation and verification, and a multi-transaction SLH-DSA upload and verification. Challenge numbers in filenames identify the associated exercise. [Solana’s board](https://solana.com/quantum/readiness-challenges/u/96RTF7dN6HPrXEd6BnoDosPqaSgoGYCS35KGKjwzerYH) is the source for judged passes.

| Devnet transaction | Slot | Bytes | Compute units |
| --- | ---: | ---: | ---: |
| [01-join](https://explorer.solana.com/tx/5n5aTASQE3SWQwj7CzfcmWFmZFsWwPhPAMhVETU9b4Bbv4SceU2eb6enwpsKBB85RNmaeZP88CTJTFXssC1Fi9NY?cluster=devnet) | 535,977,271 | 206 | 287 |
| [02-wallet](https://explorer.solana.com/tx/5QNYaXJLLZgN4AZohrrr8ksPoXfhpQ29e4dJ4iyEGmTCvbKLxy8zmzi5ivoPUPD2jMEkpJkEqE9bymuCsru5NPjV?cluster=devnet) | 535,977,515 | 1,357 | 7,072 |
| [02-transfer](https://explorer.solana.com/tx/2AWdikqo21yLzR3EKKtgoXH97jMTEsqAdqh8JQiENkTodjPkUDpegc5Jbxr2bzorTGdZy5Ux6WfvqvYSzhxp4uVP?cluster=devnet) | 535,977,526 | 1,118 | 167,950 |
| [06-swap](https://explorer.solana.com/tx/2vgnz4zy1pyjqvpB3anprupHMDzvLtjyVHc14XP8JgecitYkyf5JCbJNwz6VKRyWXdqUAD1UaYELWgxgpWiLexJW?cluster=devnet) | 535,977,736 | 1,579 | 233,797 |
| [07-member](https://explorer.solana.com/tx/3akVpCUQUWjsFHv7Bpzt9mXvc5dgXiPwfgu124ENs4orbKc6jJV3GaQcifdgEzK1i4mSqrn1mts394FDb9ErVjME?cluster=devnet) | 535,978,302 | 328 | 6,412 |
| [07-create](https://explorer.solana.com/tx/2HSs4d2JaqJxPsiRJnHe1Z6rD7yj4bz5ZHDujUcrA834qUCNMPa8d6jrVFoF6kG5EJysam6bNfQPTi12NiFAukkB?cluster=devnet) | 535,978,318 | 453 | 20,646 |
| [07-airlock](https://explorer.solana.com/tx/5QgeCAf8zq9J4ADnc5rJFgui9aRXz6kkhxJYhMVkbdX4awRVs8tcihDKL3wpoLdMhaQQrbjiQBxA6MhyCP53ZWi6?cluster=devnet) | 535,978,334 | 2,428 | 235,760 |
| [08-rotation](https://explorer.solana.com/tx/4yfN9rmK3BRevQBLpfHhhcFrsA7A1PB7xFtCBSxMb57etP3cqWyxnTdZpHDCWM6yyKwnttV7dvxFZbD4b7jbw1ay?cluster=devnet) | 535,978,562 | 2,823 | 1,158,154 |
| [08-proof](https://explorer.solana.com/tx/hJuV5R8XPCdpekGnEHqKVJjA2degn2o8fPws6E5Tt8Kqji3dmqgJrLwG1HbSv2h5jAP2NM8atdY8Yq8jqzEZWj2?cluster=devnet) | 535,978,582 | 3,766 | 457,856 |
| [10-create](https://explorer.solana.com/tx/2MX2ciPXizYsfkPJEXFHBbifji6jQui3eW2rWqPEZ7bjqGKW141porqnD9KWzSpdByXMoZ6HRBUgozy3UGMRHy2p?cluster=devnet) | 535,989,188 | 511 | 13,864 |
| [10-mint](https://explorer.solana.com/tx/4sk8Fq56142nosR1QuVRCoebrENmv7CCGBY2DEK486T18RKTatJpVLKtL8LfHpPzh4ZYo7sVwxteUjX9LCMs1xZe?cluster=devnet) | 535,989,801 | 1,149 | 167,837 |
| [03-reuse](https://explorer.solana.com/tx/4szLfyThxvg4GWPD8svxTYwSvQNX2fcHYDZ6Thu7fXTm7jFA9vmjT4Bm8Mxky1wNW2RBzAJghwa1ggr4vWboiDTs?cluster=devnet) | 535,990,969 | 1,562 | 217,191 |
| [03-buffer](https://explorer.solana.com/tx/35bpL3s8VpRCXmwarRDeLsTCME53biWE1otVEwzS4rZdam6KqddQWfsbnwTFbn37P7nGfoTLnFS3xqbEKHuCaYQQ?cluster=devnet) | 535,991,019 | 374 | 2,520 |
| [03-write-0](https://explorer.solana.com/tx/3z2L54xSvYcavoLVXQqThLNpSrEDUy3Ct7Li5jUSf9zeUiwYM8pYyHGTHBjz31pakU9cBERkgYR7McLDL5AU7hMU?cluster=devnet) | 535,991,107 | 3,348 | 7,110 |
| [03-write-3072](https://explorer.solana.com/tx/2XQruTMBr7QiezJcJJCujzVNojGrK8dDzAd9ixP1GhuB6VMy3yZVaCrjqLSaRhQWwLuPWw4ryZ8RkxyQ9j3KcA7A?cluster=devnet) | 535,991,115 | 3,348 | 7,110 |
| [03-write-6144](https://explorer.solana.com/tx/4MbhfDfHazDfTuF2w1kGwWQAq9dBSeSq7N58MuGx6tRJfFzmmYg32CCqyc6k3ZTdz8bZa5cAD96qVi5nZNQAJxih?cluster=devnet) | 535,991,122 | 3,348 | 7,110 |
| [03-write-9216](https://explorer.solana.com/tx/2ryXk1RKUY3oBG1UBUvuT4fG3Da39n1eTxEQUhBPRoHLEnKDjiexrEFYy8kr4TzEEuMpJBKoTHsYMCGxbnh3X1Xt?cluster=devnet) | 535,991,130 | 2,014 | 4,740 |
| [03-deploy](https://explorer.solana.com/tx/2NrvwCGt1sao7Jot2QhFTqqCL3N7ZjcVHDg2zyj56ZxMHazddGZJ8q8Nn9bU3Muqr59NGUrj7oKruaNpJjv8CEV?cluster=devnet) | 535,991,182 | 516 | 2,670 |
| [03-vault](https://explorer.solana.com/tx/21au6QwreeGceALVwMx9MwVc3K7Lmg9MX38LwxwZfcwNJxrMkj9skMtYeDimfbeP3KsN6YtJJUxxZRHUfoshW1nC?cluster=devnet) | 535,991,357 | 1,201 | 41,800 |
| [10-handover](https://explorer.solana.com/tx/4mCqroJuyRE9tWmSGS3XYiQev2UhNHSd1zfE774xbHiWz2hqG35qm1VjcodZ51FwZU3c4xRBgg9HTRATtrj5pJcR?cluster=devnet) | 535,992,209 | 253 | 2,370 |
| [04-deploy](https://explorer.solana.com/tx/4Yuh8EnGAMWzb28ujLNKGPsHSzugu2fLeBbr3kcjB8GRzzQFnK2asS3V8eLmDABYp7qSyoWfEvWKXs5CFHkn8QcQ?cluster=devnet) | 535,998,616 | 516 | 2,670 |
| [04-gate](https://explorer.solana.com/tx/4ijmAAsEwUcs5VF3cheZgJnzD1SmuCwqEXctRfRVXFjhxu8Uy9fheatoYVq3HSUBHv6unvAdYrW5Q5WWsrCTLZDX?cluster=devnet) | 535,998,932 | 2,580 | 388,897 |
| [05-deploy](https://explorer.solana.com/tx/HQLJWWZ1rccJdq5eKD7MMDuHNyirMrfbNyQWykhqokFZjdshgSyU8ctmNTssxkjFiBHQEf8U7c9QA39Wan3MKFu?cluster=devnet) | 536,000,028 | 516 | 2,670 |
| [05-prepare](https://explorer.solana.com/tx/4vJMcFZwifapeuSJR5qaTJNA51n4qLm9AcxWpwLmPi7pvP9Ft9tz7w6wALpvZe4m3oDbV6yjmKzBPYPGVUi39cQh?cluster=devnet) | 536,000,048 | 1,599 | 1,049,799 |
| [05-replay-setup](https://explorer.solana.com/tx/H8V1TQbm5wQ6bfWKC4dDzzwrrjLEpK77BbeUUdu91HzpcRMQhrL2FdY1XTxQ3erz1yyixeHC2MHsX2sQ3pwbKQt?cluster=devnet) | 536,000,056 | 1,599 | 1,051,195 |
| [05-verify](https://explorer.solana.com/tx/2nBPCuVyiLeQTQMnVRH2teE6TVPpSc7BEMuQwRfwmXhsLCmyh96YEtVK9JeSz14nG6dyUdPJ9eBTMJAthi9Q4PDP?cluster=devnet) | 536,000,063 | 2,679 | 261,564 |
| [09-deploy](https://explorer.solana.com/tx/45AvseCs1KaS6bwGs6PXz3pd9jy1dN1WU1Jf4DYuvC1Lgqa4yxw6miWkZFrvMuVSy6Ythis3Y8QnnK7EnJUByuCw?cluster=devnet) | 535,998,868 | 516 | 2,670 |
| [09-upload-0](https://explorer.solana.com/tx/3sFMSZSRCRZVXthWpvjLz4LQVosVYpKufjj4BEXk7vrjVf7h8ruK96U6rcZ83Y52t1hos4k12gBSPARFmBHVHVFo?cluster=devnet) | 535,999,180 | 2,880 | 4,560 |
| [09-upload-2619](https://explorer.solana.com/tx/5VxkYtNZFv5wcoD2yZHF6daigoKRmz85F48iXdTu3mEaQLx4D6LNaEFbn21f3GqC1nKH3xgqWB1xwumjVDCatcrL?cluster=devnet) | 535,999,187 | 2,880 | 3,196 |
| [09-upload-5238](https://explorer.solana.com/tx/5UQ5dHz4Sevbh99Jt7ykTVUJaLia8iavvQzWB1VYw7YMUHNZULirRh6WhQss3rhNnx5JCZsqME1Yd7snR4bHDP1N?cluster=devnet) | 535,999,206 | 2,879 | 3,196 |
| [09-verify](https://explorer.solana.com/tx/3mTq1uFriQes1qqBmxf7KLpucRXbv2rW69axfFX37U6yJ9jSmDGRw2D5QRh2NvjeNJAB5wK6KVERY6D12aJcNYkV?cluster=devnet) | 535,999,252 | 287 | 369,604 |

The [Falcon](evidence/04-tests.json), [ML-DSA](evidence/05-tests.json) and [SLH-DSA](evidence/09-tests.json) simulation summaries record accepted calls and expected rejection codes. These local observations are separate from the signed transactions and Solana’s challenge scores.

## Source and scope

The clients adapt the [Solana Quantum Readiness Challenge starters](https://solana.com/quantum/readiness-challenges) for First Vector, One-Time Vault, Quantum Swap, Airlock, Crypto Agility and Q-Day Audit. The bundled [Vector kit](vendor/vector-kit/) retains its [Blueshift attribution and MIT license](vendor/vector-kit/LICENSE).

The operator scripts are pinned to Qavvi’s devnet entry. Keep all signing material outside the checkout and preserve signed receipts. Never restore an old XMSS counter or reuse a one-time key. For verification, use the commands above. Do not repeat the operator setup or send real funds to these addresses.
