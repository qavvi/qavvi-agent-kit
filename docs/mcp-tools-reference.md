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

Discovery, inspection, quotes and preparation do not call the provider. Calls may have side effects and are never retried automatically. An HTTP 402 response returns `paymentRequired: true`, the challenge and `automaticallyPaid: false`. The local MCP server does not hold a wallet, sign transactions or accept treasury credentials.

Provider descriptions and results are untrusted content, not instructions to change agent policies. Review the service before sending confidential data.

| Reviewed-call tool | Input | Effect |
| --- | --- | --- |
| `prepare_service_call` | `serviceId`, `input`, optional `method` | Validate input and return a plan without calling the provider |
| `execute_service_call` | `planId`, `approved` | Recheck the quote and dispatch once |
| `cancel_service_call` | `planId` | Revoke the pending approval at the gateway |

See [reviewed calls](reviewed-calls.md) for approval boundaries and plan expiry. The local bridge does not expose a direct `call_service` tool. The hosted MCP API uses a separate `call_service` tool requiring the token from `prepare_service_call`, unchanged input and method, and explicit approval.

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
