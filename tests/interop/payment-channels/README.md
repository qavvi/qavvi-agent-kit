# Metered payment channel wire tests

These tests follow the experimental PQ build in [Solana Foundation payment-channels PR #115](https://github.com/solana-foundation/payment-channels/pull/115), pinned to [0187525](https://github.com/solana-foundation/payment-channels/tree/0187525e64ff30799a41cf7e65e5498c33711ab8). Run from the Capsules checkout with Node.js 24.22.1 or later.

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix tests/interop/wallet-lab
node --test tests/interop/payment-channels/*.test.mjs
```

After installation the tests run offline. The sibling wallet lab lockfile pins the experimental Solana Kit and web3.js packages. The checks import Qavvi from the current checkout.

## What the bytes represent

The [Rust fixture](https://github.com/solana-foundation/payment-channels/blob/0187525e64ff30799a41cf7e65e5498c33711ab8/program/payment_channels/tests/pq_metered.rs) supplies the synthetic channel and voucher inputs. This test uses the PQ IDL program address, a zero blockhash, deterministic public test seeds, a 1,400,000 CU limit and a 1,048,576 byte loaded account limit. It signs an 80-unit cap and a matching cumulative claim with separate ML-DSA-44 keys using the program's signing context. It derives signer registration and receipt addresses and builds the [draft instructions](https://github.com/solana-foundation/payment-channels/blob/0187525e64ff30799a41cf7e65e5498c33711ab8/docs/pq-metered-settlement.md#instruction-format).

Kit serializes the v2 messages and signed transactions. Tests verify both voucher signatures and transaction signatures on decoded bytes, check account order and signer roles, and compare SHA-256 digests of the complete transactions. Qavvi and web3.js check the six transactions within Qavvi's 8,192-byte limit. Qavvi rejects all eight larger wires. Kit and the test's ML-DSA-44 checks still measure and verify those fixtures locally.

| Transaction | Payee pays fee | Separate ML-DSA-44 fee payer |
| --- | ---: | ---: |
| Store cap, payee funds rent | 6,489 | 10,255 |
| Seal using inline cap | 8,928 | 12,694 |
| Seal using stored cap | 6,425 | 10,191 |
| Seal using stored cap and refund rent | 6,433 | 10,199 |

A plain claim needs only the transaction fee payer in addition to its embedded vouchers. It measures 8,927 bytes inline or 6,424 with an existing receipt. A seal also needs the payee's transaction signature. A distinct fee payer adds one 32-byte address and a 3,734-byte signer entry when the payee must still sign. The refund always goes to the original funder in these fixtures.

The cap and claim signatures are checked by test code. Qavvi's wallet check covers the transaction envelope. A negative test signs a transaction containing a corrupted claim to show why those checks are separate. The tests do not execute a program, register keys, check on-chain state, simulate fees or compute, settle funds, or establish cluster support. Never fund these public test keys.

## Recheck the upstream measurements

`reference.json` contains 12 sizes from the pinned upstream [Python script](https://github.com/solana-foundation/payment-channels/blob/0187525e64ff30799a41cf7e65e5498c33711ab8/scripts/pq_metered_wire.py). The script uses fixed-width placeholders. All 14 signed wire digests, including the two additional seal-with-refund cases, come from this checkout's fixtures. To compare the original script separately, run the following from the checkout with Python 3.9 or later. This optional step downloads the pinned source and verifies its hash before execution.

```sh
cd tests/interop/payment-channels
python3 - <<'PY'
import hashlib, json, subprocess, sys, urllib.request
from pathlib import Path
ref = json.loads(Path("reference.json").read_text())
url = f"https://raw.githubusercontent.com/{ref['repository']}/{ref['commit']}/scripts/pq_metered_wire.py"
source = urllib.request.urlopen(url, timeout=20).read()
if hashlib.sha256(source).hexdigest() != ref["scriptSha256"]:
    raise SystemExit("Unexpected upstream script digest")
report = json.loads(subprocess.check_output([sys.executable, "-"], input=source))
if report["transaction_bytes"] != ref["upstreamBytes"]:
    raise SystemExit("Upstream measurements differ")
print("All 12 reference sizes matched")
PY
```
