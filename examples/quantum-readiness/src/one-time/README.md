# Challenge 3. Verify a one-time vault

Qavvi opens a vault and pays 0.00075 devnet SOL into its [Falcon wallet](https://explorer.solana.com/address/EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2?cluster=devnet) in one Solana v1 transaction. The builder signs the transaction and pays the fee and rent with Ed25519. The [vault program](https://explorer.solana.com/address/4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi?cluster=devnet) requires a Winternitz authorization for the payout. Its signed digest binds the vault address and recipient. The opening instruction sets the amount.

## Verify with public data

Use Bun from the challenge package directory that contains `src` and `evidence`.

```sh
bun install --frozen-lockfile --ignore-scripts
bun test src/one-time/vault.test.ts
program=4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi
bun src/one-time/verify.ts "$program"
```

The verifier reads the transaction ID from `evidence/03-vault.signed.json`. You can also supply that ID as the final argument. No wallet connection or signing credentials are needed. The verifier checks both signatures locally and reads finalized execution data and the current spent record from Solana devnet. It tests whether the program refuses a second payout, a second payout after a simulated top-up and reopening with the original key. These simulations use unsigned envelopes and move no funds. The verifier requires the specific program error at the expected instruction, so an RPC error or exhausted compute budget cannot count as a successful rejection.

The recorded balance changes, slot and account state rely on devnet RPC. They do not independently establish consensus finality. The offline tests use the archived transaction once present. Live checks also depend on current program behavior, sufficient fee-payer balance for simulation and RPC history retention.

## Operator notes

The operator script is pinned to the Qavvi devnet program, builder, payout and recipient. Run `bun src/one-time/run.ts "$program"` for dry-run simulations. It verifies a fresh builder challenge, uses a new single-use Winternitz key and checks the wrong recipient, replay, replay after a top-up and reopening. Simulation consumes the one-time key even when nothing lands.

Only an operator using a fresh evidence directory and the original devnet builder can submit with `--send`. This creates a different one-time key, persists usage before signing and submits one atomic payment. Save the transaction ID if the RPC is slow. Use `verify.ts` to read the result before any further action. Never reset, restore or reuse the key files in the private configuration directory. Do not use these unaudited challenge components with real funds.

The instruction format follows [Solana’s One-Time Vault challenge](https://solana.com/quantum/readiness-challenges/challenge/3). The client uses `@blueshift-gg/solana-winternitz` 0.3.0.
