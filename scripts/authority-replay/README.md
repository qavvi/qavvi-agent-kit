# Replay saved Solana authority checks

A program may have changed its upgrade key yesterday and restored the original key today. A current check can miss that event. This command compares **every recorded slot** against a separately approved [authority lock](../../docs/authority-lock.md). It fails if any observation changed or has incomplete coverage.

Run from the Agent Kit source checkout with its SDK dependencies installed and Node.js 22.13 or newer on macOS or Linux. The script needs no additional packages, network, wallet or signing keys. It reads local files and prints one JSON report to standard output.

## Try the recorded Qavvi mint

Start with a new output directory. This offline example rebuilds a lock from a public test fixture and compares it with the expected fixture digest.

```sh
mkdir -p replay-example/history
cp tests/fixtures/authorities/qavvi.json replay-example/history/mint.json
node cli/authorities.mjs lock F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump \
  --record replay-example/history/mint.json --out replay-example/mint.lock.json
node scripts/authority-replay/index.mjs replay-example/mint.lock.json \
  --sha256 496439788061ba2e593e5c6b6f2b9000c885f9a69fe8592f04813a5f5fd3b47a \
  --dir replay-example/history
```

Expect one matched slot, 484765545. This fixture demonstrates the format. For deployment checks, have reviewers verify the lock's accounts, authorities and program hashes independently. Store its exact SHA-256 in protected configuration. Never derive the trusted pin from candidate files during the replay.

## Check an archive

With the source candidate installed, use the standalone command. Set `REVIEWED_PIN` from a separately trusted configuration.

```sh
npx --no-install qavvi-replay-authorities baseline.lock.json --sha256 "$REVIEWED_PIN" --dir history
```

Use a dedicated, stable directory of raw JSON snapshots previously saved by `qavvi-authorities scan --save` or `qavvi-authorities check --live --save`. Keep the lock and report outside it. Run against a copy if a collector is still writing files.

```sh
node scripts/authority-replay/index.mjs security/authorities.lock.json \
  --sha256 "$AUTHORITY_SHA256" --dir history > authority-history.json
```

Mainnet is the default. Add `--devnet` only for a separately pinned devnet archive. The script checks the exact file digest and network before reading observations. This mode does not verify detached approvals. If required, run the [signed approval check](../../docs/authority-checks.md) as a separate prerequisite with the same lock and its approved digest.

Each file contains one raw account snapshot or an array of distinct accounts at a single slot. Split files for the same slot are grouped by public address. The tool checks every pinned address exactly once per slot, in lock order. Filenames never determine chronology.

- Identical records across files are counted as duplicates. Different bytes for the same account and slot fail the entire replay, even if only supply differs.
- Each slot must be at least the lock's baseline slot. Missing accounts, unlisted accounts, mixed networks and malformed data fail the run. No invalid file is silently skipped.
- Use physical paths without symlinks, regular files without hard links and one directory containing only `.json` files. The limits are 128 files, 4 MiB per snapshot file, 64 MiB of snapshots in total and 128 KiB for the lock. Split larger archives into separate runs with the same approved lock.
- Preserve the SDK's raw UTF-8 JSON. Compact and indented forms work. Duplicate keys, alternative escape sequences and lossy numbers fail validation.

## Detect missing observations

A match on the newest record can hide earlier changes. Even checking every file misses an entire capture that never reached the directory. Start by [collecting complete account batches](../../examples/solana/authority-watch/collect.md). Choose a slot interval and acceptable distance between samples **before** inspecting the history.

```sh
node scripts/authority-replay/index.mjs security/authorities.lock.json \
  --sha256 "$AUTHORITY_SHA256" --dir history \
  --from-slot "$START_SLOT" --through-slot "$END_SLOT" --max-slot-gap "$MAX_DISTANCE"
```

All three options are required together. The first observed slot must be at or before the requested start. The last must reach the requested end. The start must be at least the baseline slot and the end must be later than the start. Only positive decimal safe integers are accepted.

The checker compares adjacent distinct observed slots. It counts the full distance of any gap that crosses the requested interval, including a gap that straddles an endpoint. A distance equal to the limit passes. For example, observations at slots 100, 103 and 111 fail a limit of 5 for slots 100 to 110. The last distance is 8.

- `authoritiesMatched` covers every observed slot, including those outside the requested window.
- `coverage` identifies missing boundaries, the largest distance and every over-limit pair. It is null when you omit the window.
- `matched` requires both account agreement and any requested coverage. These checks cannot detect changes that occurred and reverted between samples.

## Verify the archived files

A successful parse reports `historySha256`. After reviewing the complete file set, store this fingerprint and the independent lock pin over a trusted channel. Later add `--history-sha256 "$EXPECTED_HISTORY"` to the same command to detect removed, added or edited files. The tool returns `historyPinned: true` only after checking the supplied pin. Keep the coverage settings independent of the archive.

For interoperability, hash each snapshot file's exact UTF-8 bytes with SHA-256. Sort the lowercase hexadecimal results in ascending ASCII order, preserving duplicates. Construct an ASCII document with the first line `qavvi.authority-history.v1`, the second line containing the approved lock SHA-256 in lowercase hex, then one file digest per line. End every line with a single LF, including the last. Hash that document with SHA-256 to get `historySha256`. Filenames have no effect. Reformatting or regrouping records changes the digest.

## Interpret the result

| Exit | Meaning |
| --- | --- |
| 0 | Every observed slot matched and any required coverage and history pin passed. |
| 2 | Invalid lock or history pin, history or arguments. The `issue` code describes the failure. When present, `fileIndex` counts from one in sorted filename order for directories or frame order for bundles. |
| 3 | Authorities changed, a field was unsupported or the requested interval failed. Inspect `results` and `coverage`. |

The report lists results in increasing slot order. `changedSlots` and `incompleteSlots` can overlap. Each slot includes the total changed field count, up to eight changes with before and after values, and the count omitted. Use the [single-observation CLI](../../docs/authority-lock.md#stop-a-release-on-changes) for the full comparison with a complete saved batch in lock order. Mint `distinctSupplyValues` is informational. Supply changes across slots do not count as authority drift.

The lock pin covers the baseline. A separate history pin covers the supplied file set. Neither proves the source or freshness of account data. A matching archive cannot detect changes between recorded slots, establish present account state or verify Solana consensus. The report always sets `consensusVerified` to false.

Run the offline tests with `node --test scripts/authority-replay/index.test.mjs`.

## Carry an account history in one file

The source CLI can write a compressed bundle while checking a directory. Keep the lock and expected digests separate. Choose a new file in an existing directory outside the input history.

```sh
node scripts/authority-replay/index.mjs baseline.lock.json \
  --sha256 "$REVIEWED_PIN" --dir history --pack observations.json-seq.br
```

Save the resulting `historySha256` through a trusted channel. Supply it explicitly when replaying a bundle. The digest covers the lock pin and the complete set of raw record bytes. It stays the same if the compression settings or filenames change. To check the exact compressed file as well, record its own checksum separately.

```sh
node scripts/authority-replay/index.mjs baseline.lock.json \
  --sha256 "$REVIEWED_PIN" --bundle observations.json-seq.br \
  --history-sha256 "$EXPECTED_HISTORY" \
  --from-slot "$FIRST" --through-slot "$LAST" --max-slot-gap "$MAX_GAP"
```

Bundle replay uses the same lock, account, digest and coverage checks as directory replay. It never extracts files. An otherwise valid history can show drift or a coverage gap. Packing preserves that evidence and exits 3. A failed input check, digest mismatch or publication error exits 2. An existing output path is never replaced. Publish to a private local directory on a filesystem supporting hard links.

The portable format is one Brotli stream containing a UTF-8 JSON text sequence (RFC 7464). Each frame starts with byte 0x1e, followed by the exact bytes of one JSON file, then a single LF. Frames carry no paths. Preserve any whitespace in the original files. Limits are 65 MiB compressed, 128 frames, 4 MiB per JSON file and 64 MiB of JSON in total. Compression provides no confidentiality. Only distribute public observations.
