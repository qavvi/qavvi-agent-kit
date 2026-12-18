# Qavvi vault experiment

The vault supports one Raydium CPMM pool. The default build accepts only a fixture address. The pilot build binds a separate program ID at compile time. The [operator guide](../../docs/vault-operator.md) explains how to check its status. Never send funds to fixture, program or vault addresses. This is unaudited experimental software.

## What is authorized

The vault derives its address from the seeds `qavvi-vault-v1` and SHA-256 of the 1,312-byte ML-DSA-44 public key. The program prepares that key itself using [solana-ml-dsa](https://github.com/blueshift-gg/solana-ml-dsa) 0.1.0. It accepts a signature with empty context over this digest.

```text
SHA256(
  UTF8("qavvi-vault-v1") || mainnet_genesis_32 || program_id_32 ||
  opcode_u8 || nonce_u64le || valid_until_slot_u64le ||
  amount_in_u64le || minimum_out_u64le ||
  ordered_account_addresses_32_each
)
```

The 33-byte header begins at the opcode. The instruction carries that header followed by the 2,420-byte signature. The program checks the vault address, ordered accounts, nonce, amount and inclusive expiry window of 150 slots. A successful authorization increments the nonce before the cross-program invocation. A failed trade or failed balance check rolls back the entire instruction. The fee payer cannot authorize spending by signing the outer transaction.

The fixed genesis value separates signing domains. It does not check the runtime cluster. Any future release must use a cluster-specific program ID and independently validate the RPC network, executable and upgrade authority.

## Instructions

- **0, initialize.** Supply the raw public key after the opcode and accounts `[payer, vault, system]`. The system program funds rent for 21,872 bytes. The initial allocation is 1,392 bytes. The 16-byte header holds the tag `QAVVIV01` and a little-endian nonce starting at zero.
- **3, grow.** Supply only `[vault]` and no additional bytes. Two growth steps increase the account to 11,632 and then 21,872 bytes. The final step prepares the key in the region after byte 1,327. A partial account cannot spend.
- **1, swap.** Supply `[vault, authority, config, pool, source, destination, poolInput, poolOutput, tokenProgram, WSOL, USDC, observation, raydiumProgram]`. Both vault token accounts must be canonical associated token accounts. The only permitted input is between 1 and 1,000,000 raw WSOL units. The program requires a positive signed minimum and checks the exact debit and minimum credit after the call. It does not determine a fair exchange rate.
- **2, withdraw.** Supply `[vault, source, destination, tokenProgram, mint]`. A distinct authorized action transfers an exact amount of WSOL or USDC through SPL TransferChecked. The signed destination must be an existing associated token account. The minimum field must be zero. This operation does not close the vault or release its rent reserve.
- **4, retire.** A fresh ML-DSA-44 authorization covers the vault, both empty vault token accounts, the refund recipient and the classic SPL program. Both amount fields must be zero. The recipient also signs as fee payer. The program closes both token accounts and returns excess rent. A permanent 16-byte record with tag `QAVVIEND` and the consumed nonce prevents reinitialization.

## Verification limits

Run `cargo test --locked --manifest-path programs/qavvi-vault/Cargo.toml` from the Agent Kit root. The tests use the same public fixture as the JavaScript SDK. They exercise key preparation, address derivation, signature verification, account substitution, nonce reuse, expiration and balance deltas on the host.

The [Mollusk tests](../../docs/mainnet-pilot.md#reproduce-the-program-tests) execute the compiled vault and Raydium programs in a local Solana VM. They check registration, the signed swap, a drop in pool reserves after approval, withdrawals and rollback. The [SDK rehearsal](../../docs/mainnet-pilot.md) uses disposable keys and cannot broadcast.

Before any funded use, validate the complete transaction with a validator, test recovery, review program upgrade controls and obtain an independent security review. Retirement requires the original ML-DSA key. There is no in-place rotation or recovery key. A valid signature does not prove that confidential hardware reviewed the swap.
