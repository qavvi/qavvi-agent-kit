# Watch a swap on Solana devnet

Watch the Raydium WSOL and test USDC pool from a terminal. When a quote meets your target, the Agent Kit requests one encrypted review of an unsigned swap for a synthetic sender. You can verify the worker's signed response without connecting a wallet. No funds, trading keys or API key are needed.

From a trusted Agent Kit checkout with Node 24.22.1 or later, install dependencies and run the example.

```sh
npm ci --ignore-scripts
npm run capsules:watch -- WSOL-USDC 500000 1 --seconds 90 --proof capsule.json
```

The command watches 0.0005 WSOL for at least 0.000001 test USDC. This deliberately low target exercises the hardware check when the pool has liquidity. Replace `1` with your minimum **total output** in base units. Devnet prices have no cash value.

| Direction | Input units | Target units |
| --- | --- | --- |
| `WSOL-USDC` | 1 WSOL = 1,000,000,000 | 1 test USDC = 1,000,000 |
| `USDC-WSOL` | 1 test USDC = 1,000,000 | 1 WSOL = 1,000,000,000 |

Use positive integers and at most one input token. For the reverse direction, try `node examples/solana/watch-swap.mjs USDC-WSOL 1000 1`. The watch checks immediately, then waits ten seconds between checks. It stops after 60 seconds by default. Set `--seconds` from 1 to 3600, or press Ctrl+C to cancel.

## What happens on a match

1. The CLI compares your target with the estimated return after pool fees on your machine. The Solana devnet RPC sees the same seven public pool accounts in either direction, plus connection and timing metadata.
2. A match triggers another pool read. If the return drops below your target, the watch resumes. Otherwise the SDK builds an unsigned message. The minimum in the instruction and review policy is the higher of your target and the refreshed estimate less 0.5% slippage, rounded up.
3. The CLI checks a fresh Intel TDX report against [pinned measurements and a worker fingerprint](tdx/README.md). It encrypts the message and policy for the verified worker. Qavvi's relay sees timing, connection metadata and padded ciphertext. The worker sees the terms inside the protected VM. Intel provides verification data.
4. The CLI verifies the ML-DSA-65 signature and the binding to the exact message, policy and fresh challenge. It exits with a JSON summary. It never simulates, signs or submits a transaction. For wallet integration, start a [fresh review with the actual wallet](capsule-swaps.md).

Exit code 0 means a verified review. Code 2 means the watch expired. Code 1 means invalid arguments, a failed check or an output error. No software fallback or automatic submission is available. Run the Node command directly for JSON on stdout and progress on stderr. Shell history, process listings and package manager logs may reveal your test arguments.

## Recheck the evidence

The optional `--proof` flag writes a new owner-only file. Existing files are never overwritten. Use the fingerprint and measurements from an independently trusted release.

```sh
pin=eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3
node cli/verify-solana-capsule.mjs capsule.json --pin "$pin" \
  --tdx "docs/tdx/qavvi-tdx-measurements-$pin.json"
```

Compare the review ID with the one from the watch. The file authenticates a signed commitment and the hardware report. It contains timestamps and identifiers that can link requests. It omits the unsigned message, policy, challenge and private opening, so a third party cannot establish your amounts from it. The CLI's price comparison and pool slot are local observations. The worker does not certify the market price, reserve liquidity or execute a swap.
