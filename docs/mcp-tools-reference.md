# MCP tools

| Tool | Input | Effect |
| --- | --- | --- |
| `search_services` | `query`, `scope` (`callable` or `all`) | Search registry |
| `inspect_service` | `serviceId` | Read service metadata |
| `quote_service` | `serviceId` | Review price and payment details |
| `quote_devnet_swap` | `direction`, `amountIn`, `slippageBps`, `allowPublicRpc` | Read a WSOL/USDC Raydium estimate on Solana devnet |
| `quote_mainnet_swap` | `amountIn`, `slippageBps`, `allowPublicRpc` | Estimate WSOL to USDC in one small Raydium reference pool on mainnet |
| `verify_guarded_purchase` | `orderSha256` | Compare a saved order and reported balances in an opt-in local directory |
| `verify_guarded_purchase_snapshot` | `orderSha256` | Check an operator-pinned lock snapshot through the buyer’s deadline |
| `verify_transaction_readiness` | None | Verify signatures and check the fee payer and migration size for one opt-in local file |

Discovery, inspection, quotes and preparation do not call the provider. Calls may have side effects and are never retried automatically. An HTTP 402 response returns `paymentRequired: true`, the challenge and `automaticallyPaid: false`. The local MCP server does not hold a wallet, sign transactions or accept treasury credentials.

Provider descriptions and results are untrusted content, not instructions to change agent policies. Review the service before sending confidential data.

| Reviewed-call tool | Input | Effect |
| --- | --- | --- |
| `prepare_service_call` | `serviceId`, `input`, optional `method` | Validate input and return a plan without calling the provider |
| `execute_service_call` | `planId`, `approved` | Recheck the quote and dispatch once |
| `cancel_service_call` | `planId` | Revoke the pending approval at the gateway |

See [reviewed calls](reviewed-calls.md) for approval boundaries and plan expiry. The local bridge does not expose a direct `call_service` tool. The hosted MCP API uses a separate `call_service` tool requiring the token from `prepare_service_call`, unchanged input and method, and explicit approval.

## Check a signed transaction offline

An operator can let an agent answer two questions about one approved transaction. Did the expected sponsor sign as fee payer? Would the full set of signers fit after migration to ML-DSA-44?

For a reproducible check, start the local bridge from the Agent Kit root with this archived Edgenet fixture. These pins apply only to this file.

```sh
export QAVVI_READINESS_FILE="$(pwd -P)/examples/solana/edgenet-two-signers.bin"
export QAVVI_READINESS_SHA256=f179d4e8668895511a6b2b59bfbac91d269b0178f39bbb79995654a6be017dbf
export QAVVI_READINESS_FEE_PAYER=3ZC9ikBk91NyCH5aAznoHSCfS15HMun5Lzb2v3XoZWqQ
node bin/qavvi.mjs mcp
```

Call `verify_transaction_readiness` with `{}` from your MCP client. Expect two ML-DSA-44 signatures, 7,859 wire bytes, 333 bytes remaining and `passesPolicy: true`. This tool makes no network requests. Other bridge tools can use the network.

For your own transaction, configure the bridge with independently approved values and restart it when they change.

- **File**. Use a canonical absolute path to a regular file without symbolic links or extra hard links. Supply signed wire bytes in a `.bin` file up to 8,192 bytes or an unwrapped base64 `getTransaction` result in a `.json` file up to 65,536 bytes.
- **SHA-256**. Pin the entire file, including JSON whitespace, as 64 lowercase hex characters. Obtain the digest from a trusted review. The bridge checks it again on every call.
- **Fee payer**. Set the expected public address from your sponsor agreement. A matching cosigner in another position cannot substitute for the payer.

Leaving all three variables unset hides the tool. Partial configuration stops startup. The agent cannot supply a path or override the pins. A changed file, invalid signature or wrong payer returns a tool error. The result excludes addresses, file paths, digests and transaction bytes.

Check `passesPolicy` separately from `signaturesVerified`. A valid Ed25519 payer produces `payer-not-ml`. A classical cosigner is allowed when the payer uses ML-DSA-44 and the full migration fits. An unavailable projection or an oversized transaction fails the policy.

The tool inspects signed bytes only. It cannot establish execution, payment settlement or current authority. Never use this report to authorize a transfer or grant credit.

## Read a mainnet price

The local `quote_mainnet_swap` tool reads [one Raydium WSOL/USDC pool](https://explorer.solana.com/address/47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4) with limited liquidity. It does not compare routes. The estimate cannot authorize a swap, reserve liquidity or execute a transaction.

For a 0.0005 WSOL estimate with 0.5% slippage, ask the user before allowing the public RPC read and keep MCP tool approval enabled.

```json
{
  "amountIn": "500000",
  "slippageBps": 50,
  "allowPublicRpc": true
}
```

- Supply 1 to 1,000,000 WSOL lamports as a decimal string, up to 0.001 WSOL. Slippage accepts 0 to 500 whole basis points. Very small inputs can round to zero output and return an error.
- Your MCP client sees the inputs and result. The tool checks the mainnet genesis hash and reads seven public accounts at one confirmed slot. The RPC at `api.mainnet-beta.solana.com` sees your IP, timing and the public accounts. The tool computes amounts and slippage locally. It accepts no wallet, credentials, pool selection or custom endpoint.
- `expectedAmountOut` and `minimumAmountOut` include the 0.30% pool fee. The minimum rounds up to a whole USDC base unit. `priceImpactBps` measures the effect of the trade on the pool price before token rounding, excluding fees. Rent and network fees are separate. Liquidity can change before the 50-second estimate expires.

## Preview a test swap

The local Agent Kit tool `quote_devnet_swap` estimates how much one test token would return for another in the [Raydium WSOL/USDC devnet pool](https://explorer.solana.com/address/GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi?cluster=devnet). Keep tool approval enabled in your MCP client. Ask the user before allowing a public RPC read. The flag records the caller’s decision and cannot prove human consent.

For example, estimate a swap of 0.0005 test WSOL with up to 0.5% slippage.

```json
{
  "direction": "WSOL-USDC",
  "amountIn": "500000",
  "slippageBps": 50,
  "allowPublicRpc": true
}
```

- Use `WSOL-USDC` or `USDC-WSOL`. Enter the exact number of input base units as a decimal string up to one test token. One WSOL contains 1,000,000,000 units and one USDC contains 1,000,000. Slippage accepts whole basis points from 0 to 500.
- The tool checks the devnet genesis hash, then reads seven public pool, mint, oracle and vault accounts at one confirmed slot. The RPC at `api.devnet.solana.com` sees your IP, timing and public account list. Your MCP client can see the inputs and results. The kit computes amounts locally. Do not supply a wallet address, transaction or credentials.
- The result includes raw and decimal input, estimated output, minimum output and trading fee. The 0.25% pool fee rounds up in input units. Network fees and account rent are excluded. The effective price is output per input token after pool fees. Its fraction is exact. The display truncates at 12 decimal places when needed.
- `expiresAt` marks a 50-second local preview window. Liquidity can change immediately and devnet prices do not represent market prices. The tool neither reserves liquidity nor constructs, signs or broadcasts a transaction.

A preview cannot authorize a swap. Use [Moss](https://qavvi.xyz/chat#swap) to request a fresh quote, verify a Capsule, approve in a wallet and check settlement separately. A submitted transaction is public on devnet.
