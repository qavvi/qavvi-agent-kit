# Capture a single authority observation

Use [collect.mjs](collect.mjs) to preserve the complete raw account batch behind a release check, including changed or incomplete results. It reads one Solana mainnet RPC, never signs, and does nothing at import. The provider supplies the bank, finalized commitment and estimated time. The capture cannot prove independent consensus or continuous coverage. Use [two providers](corroborate.md) for a separate check.

## Prepare a private history

Use a reviewed checkout with dependencies installed, Node.js 22.13 or newer and a local POSIX filesystem supporting hard links. Run the offline tests first.

```sh
node --test tests/capsule-authority-collect.test.mjs
```

Create a private parent and dedicated history directory once. Both must belong to the effective user, have mode 0700 and reside on the same volume. Use an absolute physical path without symlinks, aliases, dot segments or a trailing slash. Trust all ancestors and allow only one writer. Keep the directory outside the repository and any public web root.

```sh
umask 077
parent=$(mktemp -d "$HOME/qavvi-capture.XXXXXXXX")
mkdir -m 700 "$parent/history"
export HISTORY="$(cd "$parent/history" && pwd -P)"
```

Reuse this history for the same lock. Supply `RPC_A` privately as an operator-controlled HTTPS endpoint and `AUTHORITY_LOCK_SHA256` from independently trusted configuration. The RPC sees your public account list and connection details. Never pass a visitor-supplied endpoint or directory.

## Capture once

Run the following from the repository root only when you intend to make a live read. There is no retry or schedule.

```sh
node --input-type=module <<'JS'
import { readFile } from "node:fs/promises";
import { collect } from "./examples/solana/authority-watch/collect.mjs";

const result = await collect({
  text: await readFile("examples/solana/authority-watch/mainnet.lock.json", "utf8"),
  sha256: process.env.AUTHORITY_LOCK_SHA256,
  endpoint: process.env.RPC_A,
  fetcher: fetch,
  directory: process.env.HISTORY,
});
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.saved ? (result.matched ? 0 : 3) : 2;
JS
```

- **0** means a fresh batch matched every pinned field and was saved.
- **3** means a valid batch was saved with drift or incomplete coverage. Stop release and inspect the observations. Changes to supply alone do not count as authority drift.
- **2** means the collector could not confirm a clean save. Inspect the history before another attempt. A failed capture cannot pass a release check.

The optional `minContextSlot` is a positive safe integer. The slot must meet both that floor and the lock baseline, then exceed every filename slot already in the directory. The collector checks the same provider's block time for the exact observed slot. It allows 120 seconds of age, 10 seconds of future clock skew, a 1 KiB clock response and 12 seconds for all RPC calls. Each saved `SLOT.json` is a raw array of SDK snapshots, limited to 4 MiB and mode 0600. Block time is reported separately. A directory accepts up to 128 captures and 64 MiB. Rotate to a fresh dedicated directory before exceeding either limit.

Replay offline after collection. The collector checks file metadata and names for admission. Only replay validates the contents of existing files. Protect any approved history digest separately.

```sh
node scripts/authority-replay/index.mjs examples/solana/authority-watch/mainnet.lock.json \
  --sha256 "$AUTHORITY_LOCK_SHA256" --dir "$HISTORY"
```

## Recover from an interrupted write

The writer flushes and closes a private sibling file named `.qavvi-SLOT-UUID.part` in the parent. It publishes a complete file by creating a hard link in history, with no replacement, then removes the sibling. A stopped process can leave the sibling behind.

1. Stop writers. Inspect the parent and history with `ls -lai` and `stat`. Confirm ownership, regular file type, device, inode and link count for both exact paths. Never follow symlinks or use wildcard removal.
2. If the history slot is absent and the sibling has one link, treat it as possibly partial. Remove only that inspected staging file. Capture again when ready. A later read may observe a different slot.
3. If both names exist, replay rejects extra hard links. Only when both names refer to the same device and inode, have exactly two links and the expected private permissions, unlink the exact sibling in the parent. Leave the history file intact. If anything differs, stop and investigate.
4. Replay the history. Investigate changes, incomplete coverage and gaps before resuming. A capture cannot reconstruct missing historical banks.
