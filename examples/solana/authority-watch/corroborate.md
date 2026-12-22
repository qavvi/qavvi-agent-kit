# Check one authority lock with two RPC providers

Use this optional mainnet check before a release. Each provider must match the same approved [authority lock](README.md), including any pinned program's code hash and upgrade authority. Changes to mint supply alone do not affect the result. Distinct hostnames do not guarantee independent providers or consensus. Both providers supply their own account state, finality and estimated block time.

## Run once

From a reviewed repository checkout with dependencies installed and Node.js 22.13 or newer, run the offline tests first.

```sh
node --test tests/capsule-authority-corroborate.test.mjs
```

For a live read, set `RPC_A` and `RPC_B` privately to HTTPS endpoints operated by separate organizations. Store the independently approved SHA-256 in `AUTHORITY_LOCK_SHA256`. Keep all three settings outside the candidate checkout. Use trusted operator configuration only. Both providers see your network address and the list of public accounts.

The following snippet explicitly opts into six read-only RPC calls at most. Importing [corroborate.mjs](corroborate.mjs) alone does nothing. There is no CLI, retry, signing or broadcast.

```sh
node --input-type=module <<'JS'
import { readFile } from "node:fs/promises";
import { corroborate } from "./examples/solana/authority-watch/corroborate.mjs";

const result = await corroborate({
  text: await readFile("examples/solana/authority-watch/mainnet.lock.json", "utf8"),
  sha256: process.env.AUTHORITY_LOCK_SHA256,
  endpoints: [process.env.RPC_A, process.env.RPC_B],
  fetcher: fetch,
});
console.log(JSON.stringify(result, null, 2));
if (result.matched !== true) process.exitCode = 1;
JS
```

## Interpret the result

Gate only on the top-level `matched`. The two observations follow endpoint order. Each row's `lockMatched` covers only the pinned fields. The report includes slots, block times in Unix seconds and counts of field changes and incomplete accounts. It omits endpoint URLs and raw provider errors.

| Reason | Operator response |
| --- | --- |
| `matched` | Both complete reads agree with the lock and meet this example's freshness limits. |
| `invalid-config` | Check the independent digest, mainnet lock, fetch implementation and distinct hostnames. |
| `unavailable` | Stop on a failed read, wrong network, missing block time, cancellation or shared 12-second deadline. |
| `stale`, `slot-skew`, `clock-conflict` | Check the operator clock and provider lag. |
| `drift`, `incomplete` | Inspect the [individual changes](README.md#reproduce-the-result-offline). Review any replacement pin independently. |

Both reads require finalized commitment at or after the baseline slot. This example tolerates 32 slots of skew for providers at slightly different tips. It queries each provider's exact observed slot with `getBlockTime` and limits each time response to 1 KiB. At completion both times must be at most 120 seconds old and at most 10 seconds ahead of the local clock. Equal slots require equal block times. These are local release checks. The result always reports `consensusVerified: false`.
