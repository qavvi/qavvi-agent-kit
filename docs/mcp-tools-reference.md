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
| `replay_public_payment` | `signature` | [Replay a saved SOL payment](#replay-a-saved-sol-payment) against one or two pinned local records |
| `verify_public_payment_audit` | `signature` | [Verify a hardware audit offline](#verify-a-hardware-audit-offline) using a pinned bundle and optional reference |

Discovery, inspection, quotes and preparation do not call the provider. Calls may have side effects and are never retried automatically. An HTTP 402 response returns `paymentRequired: true`, the challenge and `automaticallyPaid: false`. The local MCP server does not hold a wallet, sign transactions or accept treasury credentials.

Provider descriptions and results are untrusted content, not instructions to change agent policies. Review the service before sending confidential data.

| Reviewed-call tool | Input | Effect |
| --- | --- | --- |
| `prepare_service_call` | `serviceId`, `input`, optional `method` | Validate input and return a plan without calling the provider |
| `execute_service_call` | `planId`, `approved` | Recheck the quote and dispatch once |
| `cancel_service_call` | `planId` | Revoke the pending approval at the gateway |

See [reviewed calls](reviewed-calls.md) for approval boundaries and plan expiry. The local bridge does not expose a direct `call_service` tool. The hosted MCP API uses a separate `call_service` tool requiring the token from `prepare_service_call`, unchanged input and method, and explicit approval.

## Replay a saved SOL payment

Give an agent the public transaction signature from your records. The local `replay_public_payment` tool checks the payer’s Ed25519 signature and compares the amount, fee, balance changes, reported status and block position in an [archived mainnet record](../examples/solana/public-payment/README.md#replay-the-record-offline). It works offline and accepts only the simple, single-signer v0 SOL transfers supported by the public record verifier.

The operator chooses the allowed signatures and file digests before starting the bridge. For the bundled public transfer, run this from the full Agent Kit checkout after installing dependencies.

```sh
inbox="$(mktemp -d)"
sig='4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF'
digest=ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c
cp examples/solana/public-payment/record.json "$inbox/$digest.json"
printf '[{"signature":"%s","recordSha256":"%s"}]\n' "$sig" "$digest" > "$inbox/pins.json"
QAVVI_PUBLIC_PAYMENT_INBOX="$inbox" node bin/qavvi.mjs mcp
```

Call `replay_public_payment` with this input.

```json
{"signature":"4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF"}
```

Expect `lamports` of `"47729801"`, a `feeLamports` of `5000` and index `7` in slot `485853042`. The payer signed the transfer. The archived RPC reported the slot and finalized status. A matching digest establishes file identity only. The result cannot establish independent consensus, a hardware audit or a review before signing. Never use it to authorize signing, release funds or credit an order.

For your own records, obtain the expected signature and lowercase SHA-256 digest separately from the evidence. Protect the directory and its parents from writes by agents and providers. Supply only public records. Anyone with tool access and a matching signature can see the amount, fee, slot and file and message hashes. The reply omits account addresses, balances, raw transactions and other signatures.

- Set `QAVVI_PUBLIC_PAYMENT_INBOX` to an absolute directory to enable this tool. Leave it unset to keep the tool disabled.
- Store a nonempty array of entries with `signature` and `recordSha256` in `pins.json` (64 KiB maximum). Invalid or duplicate signatures prevent startup. Restart the bridge to change or revoke pins.
- Keep each original record in a regular file named `<recordSha256>.json` (5 MiB maximum). The bridge rereads the file on every request. An unknown signature, changed bytes including whitespace, or inconsistent evidence returns an error. The agent cannot choose a path, supply an RPC endpoint or replace a pin through this tool.

### Require agreement with a second record

Add `referenceSha256` to a payment entry to require [two exact files](../examples/solana/public-payment/README.md#pin-both-records-before-comparing). The agent still supplies only the signature. The bridge checks both file digests and both observations on every call. Missing files, changed bytes or conflicting balances, slots or block positions return a tool error. There is no fallback to a single record.

To try it, stop the earlier bridge and run this from the same checkout with the example `sig` and `digest`. This uses a fresh directory so it leaves the original setup intact.

```sh
paired="$(mktemp -d)"
ref=92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b
cp examples/solana/public-payment/record.json "$paired/$digest.json"
cp examples/solana/public-payment/reference.json "$paired/$ref.json"
printf '[{"signature":"%s","recordSha256":"%s","referenceSha256":"%s"}]\n' "$sig" "$digest" "$ref" > "$paired/pins.json"
QAVVI_PUBLIC_PAYMENT_INBOX="$paired" node bin/qavvi.mjs mcp
```

Call `replay_public_payment` again. Require `digestChecked`, `referenceChecked` and `referenceDigestChecked` to be true for this policy. The example reports the same transfer slot, 485853042, at two different RPC read heights (`statusContextSlot` 486907661 and `referenceStatusContextSlot` 486908952). Single-record entries omit the reference fields.

If `referenceIdenticalBytes` is true, the records are byte-for-byte copies. Different bytes can also come from one source. The tool always reports `independentSourcesVerified: false` for a pair. Agreement cannot substitute for a hardware audit, prove consensus or authorize credit.

### Check the payment against your order

An operator can require [an exact SOL transfer](../examples/solana/public-payment/README.md#match-a-transfer-to-an-order) in `replay_public_payment` and `verify_public_payment_audit`. Add `expectedSolTransfer` to the appropriate entry in each tool's own `pins.json`. Use the sender, recipient and transfer amount from the approved order. Keep this file local and restart the bridge after changing it.

For example, this payment inbox checks the two files from the preceding example against a test order.

```json
[
  {
    "signature": "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF",
    "recordSha256": "ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c",
    "referenceSha256": "92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b",
    "expectedSolTransfer": {
      "sender": "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
      "recipient": "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
      "lamports": "47729801"
    }
  }
]
```

Use distinct Ed25519 wallet addresses. Enter the amount in lamports as a positive decimal string, without leading zeros or the network fee. A partial order stops startup. A valid order for a different transfer fails the call.

The agent supplies only the signature. Require `solTransferMatched: true` when an order is mandatory. The response omits the wallet addresses and still shows the public amount and fee. Without a configured order the marker is absent. A match cannot replace missing audit evidence, establish invoice uniqueness or authorize credit.

## Verify a hardware audit offline

Use `verify_public_payment_audit` to check a pinned Intel TDX worker’s audit of a public SOL transfer that Solana RPC reported as finalized. The tool checks the wallet’s Ed25519 signature, the worker’s ML-DSA-65 signature, the reported block position and the hardware evidence. It uses the bridge’s clock and cached Intel verification data. It never calls an RPC or fetches fresh evidence.

The operator enables this tool separately from [record replay](#replay-a-saved-sol-payment). For the public example, first obtain [the payment bundle](../examples/solana/public-payment/README.md#verify-the-hardware-audit-offline). In the full Agent Kit checkout, place it at `payment.json` and set `BUNDLE_SHA256` to the 64 lowercase hex digits saved separately when you approved that bundle. Never take the expected hash from the file being checked.

```sh
(
  set -eu
  test "${#BUNDLE_SHA256}" -eq 64
  printf '%s' "$BUNDLE_SHA256" | grep -Eq '^[0-9a-f]{64}$'
  inbox="$(mktemp -d)"
  sig='4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF'
  ref=92d5065831153afdd82c8be77f4c1846a46288568b56272096fdbe24f5adce0b
  cp payment.json "$inbox/$BUNDLE_SHA256.json"
  cp examples/solana/public-payment/reference.json "$inbox/$ref.json"
  printf '[{"signature":"%s","bundleSha256":"%s","referenceSha256":"%s"}]\n' "$sig" "$BUNDLE_SHA256" "$ref" > "$inbox/pins.json"
  QAVVI_PUBLIC_AUDIT_INBOX="$inbox" node bin/qavvi.mjs mcp
)
```

Call `verify_public_payment_audit` with the public signature alone.

```json
{"signature":"4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF"}
```

For this example, expect `scope` of `archived-post-settlement-audit` and `hardwareVerified` true. The second record agrees about the transfer (`referenceChecked`) and matches the operator's [reference digest](../examples/solana/public-payment/README.md#pin-the-exact-reference-file) (`referenceDigestChecked`). Its RPC context slot differs, so `referenceIdenticalBytes` is false. The tool cannot establish that the two sources are independent. The audit time (`issuedAt`, Unix milliseconds) is separate from transaction time. Finality remains RPC-reported. The result cannot establish pre-signing review or authorize signing, payment or credit.

For other payments, use an absolute directory controlled by the operator. Protect it and its parents from agent and provider writes. Include only public evidence. Any caller with a matching signature can see the amount, fee, slot, audit time and evidence hashes.

- At startup the bridge reads `pins.json` once (64 KiB maximum). Use one entry per signature. Restart to change pins. Unset `QAVVI_PUBLIC_AUDIT_INBOX` to disable this tool.
- Each request checks the original bytes of the bundle (8 MiB maximum) and any pinned reference (5 MiB maximum). Name each regular file after its lowercase SHA-256 followed by `.json`. Omit `referenceSha256` to check only the bundle. If present, the reference must match both its digest and the transfer.
- Missing, altered or expired evidence fails the audit. A successful record replay cannot replace it. The offline verifier cannot learn about later revocations. To refresh expired Intel data, the operator must prepare a new bundle, approve its digest and restart the bridge.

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
