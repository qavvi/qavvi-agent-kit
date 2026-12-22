# Offline merchant ledger contention benchmark

Run from the Agent Kit root after installing dependencies. Use Node.js 24.22.1 on macOS or Linux with a local filesystem.

```sh
node scripts/order-contention/run.mjs
node scripts/order-contention/run.mjs --full
```

| Workload | Independent child processes | Orders | Reservation attempts | Payment orders | Claim attempts |
| --- | ---: | ---: | ---: | ---: | ---: |
| Default smoke | 2 | 4 | 8 | 2 | 4 |
| Full | 4 | 128 | 512 | 32 | 128 |

Each run creates an owner-only temporary directory and a dedicated SQLite ledger. The runner accepts no database path, keys, endpoints or custom inputs. It starts fresh processes without inheriting application credentials, uses in-memory test fixtures, and removes the temporary files after the run. SIGINT and SIGTERM request cleanup. The runner cancels stalled IPC rounds after 15 seconds and sets a 45-second smoke or 180-second full deadline.

## What the benchmark checks

1. Hold an independent write lock until each contender reports `SQLITE_BUSY`. The first order must remain open. Release the lock before the ordinary reservation races.
2. Have every process attempt to consume the same challenge. Require exactly one winner per order. The SDK issues a fresh challenge for each order.
3. For the payment subset, use signed fixtures for equal numbers of SOL and USDC transfers. Test missing finalization records and reject attempts to reuse a signing reservation. All processes wait at the final simulated RPC response before competing for a single credit.
4. Kill selected winning children after a committed reservation or credit. Start a replacement process against the same ledger and check for `pending` or `paid` respectively. The full run exercises eight reservation restarts and four credit restarts.
5. Refuse every second credit, reconcile the payment read-only and check SQLite integrity, foreign keys, distinct messages, challenges and transaction IDs.

## Read the result

Standard output contains a single JSON object. Exit code 0 requires `ok: true`. Exit code 1 indicates failure and `failedAt` identifies the stage. Invalid arguments exit with code 2. No payment identifiers, private proofs, wallet addresses or key material appear in the output.

Check `stages.reservation.winningOrders` and `stages.claim.winningOrders` against `orders` and `payments`. The runner also checks each individual race. The separate `busyControl` intentionally records busy errors. Such errors fail ordinary races. Per-stage median, p95 and maximum latency measure local worker calls in milliseconds. Claim timings include the synchronization wait. They exclude child startup and fixture preparation.

## Limits

The benchmark loads `qavvi-agent-kit/solana/order-store` from the checkout. Every child has an independent connection to the same local file. A child-only module hook substitutes a fixture pin and simulated hardware report for the two settlement modules. The SDK still checks locally generated Capsule and Ed25519 signatures. Signed bytes are prepared in memory before reservation to exercise the ledger. RPC responses and balances are synthetic. No wallet signs, no network request is sent and no funds move.

This checks contention and recovery after committed writes. It does not test a crash during a disk write, real attestation, distributed storage, network finality or production capacity. The package release pins remain unchanged.
