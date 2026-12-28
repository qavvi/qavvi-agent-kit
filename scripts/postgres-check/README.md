# Offline PostgreSQL order checks

From an Agent Kit checkout with its dependencies installed, use Node.js 24 and a regular unprivileged account on macOS or Linux. Install PostgreSQL server tools locally. The runner finds `pg_config` under `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` or `/bin` and uses the matching `initdb` and `postgres` binaries. No running database is needed.

Install the optional driver once outside the checkout.

```sh
tools="$(mktemp -d)"
npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund pg@8.23.1
```

Run the check offline.

```sh
NODE_PATH="$tools/node_modules" node scripts/postgres-check/run.mjs
```

The runner accepts no database path, connection string or arguments. It creates a private directory under `/tmp`, initializes a fresh cluster and starts its own child process. PostgreSQL listens on a single Unix socket inside that directory with TCP disabled. Both PostgreSQL and the test process start with isolated environments. The runner stops its children and removes the cluster after the test, including on SIGINT and SIGTERM. It uses a 45-second deadline. PostgreSQL 14.20 on macOS used about 35 MiB of temporary space.

A setup role provisions the schema and inserts historical test rows. Three separate one-connection pools run the adapter as a restricted role with schema usage, select and insert privileges. The runner checks all of the following.

- Duplicate IDs, duplicate unsigned messages and competing reservations.
- Two races to credit the same payment, one each for SOL and USDC. All claimants wait at a simulated RPC response while another connection reads status.
- A real PostgreSQL restart with one paid order, one pending order from the races and two pending orders with conflicting transaction IDs.
- Order term mismatches, missing finalization evidence, duplicate signatures and a changed settlement slot.
- Storage of the unsigned message and challenge digest. Raw challenges and private review openings stay outside the order tables. The stored message itself contains payment details.
- Review deadlines during lock waits, timeout rollback, expired orders, lost or late commit acknowledgements and read-only reconciliation.

The recovery check exercises all six [merchant routes](../../examples/solana/merchant/README.md) with in-process Web Requests. Two customers use the same order number for different assets. The handler checks disposable sessions and CSRF tokens, permits one of three competing reservations per order and withholds receipts until credit. The test drops the SOL claim response and simulates losing the USDC database acknowledgement after commit. It then closes all pools and recovers each payment using a fresh session, status and receipt. Replaying the approval or claim must fail without another RPC read. Reconciliation must report a match without authorizing another credit.

The [batch audit](../../examples/solana/merchant/audit.md) reads those same two orders after recovery. It checks exact lamports, micro-USDC and recorded fees per asset. An unknown customer or a mismatch of one micro-USDC must suppress the entire batch’s totals. The runner checks that all three append-only tables retain their original row counts and that no simulated RPC request occurs during reporting.

The settlement witness checks open a separate store with the [secondary reader](../../examples/solana/merchant/reader.mjs) and a synthetic transport. For each asset, claims and reconciliation must reject a missing primary record, a different network, an unavailable reader, a different eligible slot and an incorrect balance change. During each secondary request the test checks PostgreSQL for open application transactions and premature credits. An exact match allows reconciliation without credit, then one successful claim. A later outage blocks fresh reconciliation and leaves the recorded credit intact. Both RPC datasets and the hardware evidence are simulated.

The [transaction ID checks](../../docs/postgres-store.md#resolve-conflicting-transaction-ids) keep the signed transfer fixed and replace one reader's `signature` or `transactionId` with another fixture's signature. For SOL and USDC, both claim and reconciliation must reject each conflict before and after the restart. A primary conflict must stop before any secondary request. All three pools must agree that the original reservation survived. Reconciliation with matching labels and with omitted labels must agree. After credit, fresh conflicts must leave the paid order unchanged.

Exit code 0 with `ok: true` means the checks passed. The `reserved` and `paid` counters cover only the direct store races. Each must equal 2. The separate `merchant` result reports six routes and both recovered assets. An error reports the failing stage without driver diagnostics, payment identifiers or review contents.

The test uses disposable signing material and the shared [offline contention fixtures](../order-contention/README.md). The child substitutes test hardware evidence for the two settlement modules and intercepts network reads in memory. It verifies real fixture signatures generated ahead of the races. In a real checkout, reserve the signing attempt before asking the wallet to sign. The test never connects a wallet or submits a transaction. The restart is orderly. These checks cannot establish crash durability, failover behavior, production capacity or chain finality.
