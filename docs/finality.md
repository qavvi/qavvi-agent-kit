# Verify a post-quantum block proof

Capsules can answer one question offline. Given a particular Solana block, authenticated validator records and a set of votes, do the signatures and stake meet the rules in [SIMD-0772](https://github.com/solana-foundation/solana-improvement-documents/pull/772)?

For the newer 44-byte peer header and proof of possession, see [the merged proposal checks](simd-0772.md).

This implementation targets [draft revision 2d40958](https://github.com/solana-foundation/solana-improvement-documents/blob/2d40958ce17c733d52a230d374ba1961734c3844/proposals/0772-post-quantum-consensus-safety.md). The included votes are synthetic. The SDK makes no network activation claim. Existing payment checks still use RPC settlement data. A successful block check alone cannot justify crediting a payment.

For an exact payment, [check transaction inclusion and SOL settlement](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality-settlement.md) with additional shred and execution evidence. The block-only results below remain unchanged.

[Check a transaction in an earlier block and audit the votes with two implementations](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/consensus.md).

## Run the demo

Use Node.js 22.13 or later. Install once, then run the verifier offline.

```sh
npm install @qavvi/capsules
npx --no-install qavvi-verify-finality --demo
```

From an installed Agent Kit checkout, use `npm run capsules:verify-finality -- --demo`. The [sample files](https://github.com/qavvi/qavvi-agent-kit/tree/main/examples/solana/finality-demo) contain public keys and signatures. Node's OpenSSL implementation generated the signatures. The SDK checks them with Noble. No private key, wallet or RPC is involved in verification.

The command labels the result `synthetic-demo`. Read the trace in arrival order. Each epoch has 100 units of admitted stake in this example.

| Proof epoch | Slot | Signing stake in E | Signing stake in E + 1 | Last verified slot | Reason |
| --- | --- | --- | --- | --- | --- |
| 10 | 1050 | 60 | 60 | 1050 | Both thresholds met exactly |
| 12 | 1250 | 61 | 68 | 1050 | Epoch 11 is missing |
| 11 | 1150 | 65 | 62 | 1250 | The late proof closes the gap |

The demo also changes one validator's key in epoch 12. Delete the proof for epoch 11 from a copy of the bundle and verification of slot 1250 will fail, even with both stake thresholds met.

## Check an exact block

Keep the expected slot and block ID separate from the supplied proof. Use the block ID committed to by the votes, a 32-byte double Merkle root encoded as base58. A recent blockhash, transaction ID or slot alone cannot identify this target.

```sh
npx --no-install qavvi-verify-finality --trust trusted.json --proof bundle.json --slot "$SLOT" --block-id "$BLOCK_ID"
```

The command exits unsuccessfully on missing or invalid evidence. It never switches to the demo or to an RPC. A successful caller-supplied check still reports `networkActivationVerified: false`. The operator supplies that trust separately.

```js
import { verifyFinalityBundle, replayFinalityBundle } from "@qavvi/capsules/finality"

const target = { slot, blockId }
const verified = verifyFinalityBundle(bundle, trust, target)
// For diagnostics, use this alternative to include every reporting decision.
const { result, trace } = replayFinalityBundle(bundle, trust, target)
```

The full checkout exposes the same API at `qavvi-agent-kit/solana/finality`. Both functions throw on failure. They report `scope: "block-only"` and `transactionInclusionVerified: false`. A transaction signed with ML-DSA-44 does not by itself establish consensus finality. A block proof does not establish transaction inclusion, execution success, balances, or wallet approval.

## Establish trust before collecting votes

1. Authenticate the cluster genesis hash, expected shred version and actual activation epoch and slot of **finalization voting** through your own verified chain state. Key registration and admission are separate features.
2. For each epoch starting at voting activation through the target epoch plus one, obtain the complete admitted vote account set from authenticated validator replay. Include nonvoters, stake that enters or leaves the set, and the public key effective for each account in that epoch. A current account query cannot reconstruct this history.
3. Pin `finalityEpochDigest(record)` only after authenticating each record. Retain these digests separately from untrusted proofs. A party that chooses both the trust file and the votes can invent an entire network. Matching a digest confirms only that the supplied record matches the one you pinned.
4. Independently select the expected slot and block ID. If deriving the finality of an ancestor, authenticate every parent link by replaying the committed blocks.

The SDK does not implement validator admission, Alpenglow replay or state synchronization. Its safety assumptions include a common trusted starting state, deterministic replay and less than 20% adversarial stake under the draft's cross-epoch model. It cannot guarantee liveness. An ordinary RPC response reporting a finalized transaction does not supply these proofs.

### Registration and epoch records

`deriveFinalityRegistration(voteAccount)` derives the canonical Vote Program PDA. `parseFinalityRegistration({ voteAccount, address, owner, data })` checks that address, its owner and the exact 1,316-byte PQF1 account layout before returning the 1,312-byte public key. The caller authenticates account state. An update in E is sampled at the start of E + 1 for E + 2. `decodeFinalityRegistrationInstruction(data)` decodes the proposed instruction 21, which alone cannot establish an effective key.

The JSON trust file contains `genesisHash`, numeric `shredVersion`, `activationEpoch`, `activationSlot` and ordered `epochDigests`. Each epoch record contains `genesisHash`, `epoch`, inclusive `firstSlot` and `lastSlot`, and `validators`. Each validator has a base58 `voteAccount`, a `stake` and a `publicKey`. Use canonical unsigned 64-bit decimal strings for epochs, slots and stake. Epoch slot ranges must be contiguous.

For interoperability, the Qavvi digest is lowercase SHA-256 hex of the following concatenation. This is a local pin format. Solana does not sign the digest.

1. UTF-8 `qavvi.simd-0772.epoch.v1` followed by one zero byte.
2. Decoded 32-byte genesis hash, then epoch, first slot and last slot as little-endian u64 values.
3. Validator count as a little-endian u32.
4. Rows sorted lexicographically by decoded vote account. Each row contains that 32-byte account, little-endian u64 stake and the raw 1,312-byte ML-DSA-44 key.

## Capture votes and resume after a restart

Use the observer when one feed carries votes for multiple slots or when a block needs more votes than a single recording contains. It checks each complete vote, saves progress across blocks and waits for missing epochs. Run the recovery example after installing the SDK.

```sh
npx --no-install qavvi-observe-finality --demo
```

The demo writes a temporary checkpoint with five synthetic votes, opens it with a separate SHA-256 pin and checks every signature again. Slot 1250 has a quorum, but epoch 11 is still missing. One late vote completes that epoch. The observer exports a bundle, then a fresh verifier checks it. The demo removes its temporary files.

### Use your own capture

Create the [independent trust file and epoch records](#establish-trust-before-collecting-votes) first. The separate `epochs.json` file is a JSON array of complete records with base64 public keys, like the `epochs` array in the sample bundle. Preserve your original capture until you have verified a successful save. Use a new filename each time.

```sh
npx --no-install qavvi-observe-finality --trust trusted.json --epochs epochs.json \
  --input first.capture --save first.json
```

Store the returned `checkpointSha256` separately in trusted storage as the latest checkpoint identifier. To resume, supply that exact value as `CHECKPOINT_SHA256`. Obtain `SLOT` and `BLOCK_ID` independently from your application.

```sh
npx --no-install qavvi-observe-finality --trust trusted.json --epochs epochs.json \
  --resume first.json --sha256 "$CHECKPOINT_SHA256" --input late.capture \
  --save second.json --slot "$SLOT" --block-id "$BLOCK_ID" --export proof.json

npx --no-install qavvi-verify-finality --trust trusted.json --proof proof.json \
  --slot "$SLOT" --block-id "$BLOCK_ID"
```

The observer writes at the end of the stream. Use `--input -` for a finite pipe. Add `--slots 1050,1150,1250` to collect only selected slots. The filter allows competing block IDs at each selected slot. Excluding a required earlier epoch still prevents verification. A filtered feed cannot reveal conflicts outside its coverage.

| Exit | Observer result |
| --- | --- |
| 0 | Capture saved. If an exact target was requested, the target passed verification. Without a target there is no block decision. |
| 2 | Capture saved. The requested block is unseen, still collecting votes, waiting for an earlier epoch, or differs from a block with quorum. No proof exported. |
| 1 | Processing failed. Inspect stderr. Keep the original inputs. Conflicting direct proofs halt reporting and the CLI attempts to preserve both sets of votes for investigation. |

A checkpoint may include a single vote from a block without quorum. A proof bundle is only available after verification. It contains the requested direct proof, one proof for each required earlier epoch, and supporting epoch records. It omits unrelated targets and incomplete quorums. The receiving application must supply its own trust pins and target.

### Integrate a validator feed

Supply a source of v2 datagram payloads. The SDK handles framing for saved captures and pipes. It does not connect to a validator or implement QUIC. The Qavvi capture format prefixes each datagram with a little-endian u16 payload length of 336 or 1156. `encodeFinalityFrame(bytes)` adds that prefix. `readFinalityFrames(stream)` accepts a byte stream split anywhere, including a browser Blob stream. If your transport already returns individual datagrams, call `observer.push(bytes)` directly.

```js
import {
  createFinalityObserver, readFinalityFrames, verifyFinalityBundle
} from "@qavvi/capsules/finality"

const observer = createFinalityObserver(trust, epochs, previousCheckpoint)
for await (const packet of readFinalityFrames(captureStream)) {
  observer.push(packet)
}
const snapshot = observer.checkpoint()
const decision = observer.inspectBlock(target)
if (decision.state === "verified") {
  const bundle = observer.exportBundle(target)
  const checked = verifyFinalityBundle(bundle, trust, target)
  console.log(checked.slot, checked.blockId)
}
```

Omit the third argument on first use. The observer drops invalid votes, unrelated accounts and duplicates. It stops collecting for one block ID at quorum. It continues checking votes for competing block IDs. Check `status().missingEpoch` if a direct quorum remains pending. Use `verifyBlock(target)` for a strict decision. A second quorum for a different block at the same slot throws `QAVVI_FINALITY_CONFLICT` and halts reporting. An intact checkpoint containing the conflict also fails on restore.

Node applications can store the snapshot in an existing trusted physical directory. Replace these file helpers with your own storage in a browser. The full Agent Kit paths are `qavvi-agent-kit/solana/finality` and `qavvi-agent-kit/solana/finality/files`.

```js
import {
  saveFinalityCheckpoint, loadFinalityCheckpoint
} from "@qavvi/capsules/finality/files"

const pin = await saveFinalityCheckpoint("session-001.json", snapshot)
// Persist the pin independently and retrieve the latest trusted pin at startup.
const saved = await loadFinalityCheckpoint("session-001.json", pin)
const resumed = createFinalityObserver(trust, epochs, saved)
```

The file helpers require POSIX no-follow opens, hard links and directory sync. They reject overwrites and limit JSON files to 64 MiB. The file digest covers the exact bytes. An attacker able to roll back both the checkpoint and its trusted pin could erase progress or evidence of a conflict. Retain pins in storage protected against rollback. A digest alone cannot authenticate a network.

Restoring rechecks the network, draft revision, activation, epoch pin prefix, signatures and both stake tallies. Supply additional authenticated epochs on restart by extending the original ordered pins and records. Partial datagrams are discarded at checkpoint time. Replay overlapping capture segments to recover any vote split across a restart. Repeated valid votes never add weight twice.

Each in-memory observer holds up to 4,096 partial votes and 16,384 verified votes across all tracked blocks. Use finite captures, rate limits and selected slots. At capacity the observer rejects more input. Preserve the original evidence and replay an appropriate subset including a direct proof for every required epoch. Never discard known conflict evidence. A malformed length or truncated final frame aborts capture processing.

## Run a local proof service

A backend can collect votes once and answer queries from other processes on the same machine. Each client downloads the signed evidence and checks it against its own authenticated records. It never accepts a server verdict as proof.

Use Node.js 22.13 or later with a local POSIX filesystem. Node may print an experimental SQLite warning. This demo uses a temporary database, synthetic signatures and the loopback interface only.

```sh
npx --no-install qavvi-serve-finality --demo
```

The service rechecks five votes on restart. A client asking for slot 1250 receives HTTP 409 while epoch 11 is missing. After the sixth vote arrives, the client downloads the bundle and verifies the expected block. The demo closes the server and deletes its temporary files.

### Start your own collector

[Establish trust](#establish-trust-before-collecting-votes) first. Supply the same `trusted.json`, ordered `epochs.json` array and [framed capture](#use-your-own-capture) as the observer. The service does not connect to validators. Run these commands in your project with a new private directory outside source control.

```sh
mkdir -m 700 state
npx --no-install qavvi-serve-finality --init-token state/token.json
npx --no-install qavvi-serve-finality --trust trusted.json --epochs epochs.json \
  --db state/votes.sqlite --token-file state/token.json --input votes.capture --port 9317
```

Use `--input -` for a pipe. Omit the port to let the OS choose one and read `baseURL` from the `ready` event. Keep stdout flowing. The command emits JSON lines with a journal head on open and after every accepted vote. Save the latest `head.digest` outside the journal in rollback-protected storage. The server continues serving after `caught-up` until you interrupt it.

From a second terminal, set `SLOT` and `BLOCK_ID` from an independent source. Supply your own verified trust file and the same private token file.

```sh
npx --no-install qavvi-verify-finality --trust trusted.json --server http://127.0.0.1:9317 \
  --slot "$SLOT" --block-id "$BLOCK_ID" --token-file state/token.json
```

The client exits unsuccessfully if the proof is unavailable or fails verification. It never falls back to an RPC. An HTTP 200 alone says nothing about the authenticity of the block.

### Resume from disk

Stop the server. Set `HEAD_DIGEST` to the latest separately retained digest. To resume without ingesting more votes, omit `--input`.

```sh
npx --no-install qavvi-serve-finality --trust trusted.json --epochs epochs.json \
  --db state/votes.sqlite --token-file state/token.json --port 9317 \
  --anchor "$HEAD_DIGEST" --input next.capture
```

The service commits each verified vote before reporting its quorum. Partial packets stay in memory. Overlap captures across restarts to recover split votes. A saved digest must match a prefix of the journal. A crash may leave extra committed votes beyond that prefix. The service checks the full chain, replays every signature and recomputes stake before serving. An old digest cannot detect loss of later votes. Keep your latest digest current, especially after a conflict.

Use one writer and a physical directory you control. Keep the original authenticated records and extend them only with newly authenticated epochs. Conflicting direct proofs halt verification even after restart. Preserve the journal and captures for investigation. Never roll back to make a conflict disappear.

### Integrate the proof service

```js
import { openFinalityIndex, startFinalityServer } from "@qavvi/capsules/finality/service"
import { fetchVerifiedFinality } from "@qavvi/capsules/finality"

// The Node collector owns the journal. Supply anchor on subsequent opens.
const index = openFinalityIndex({ path, trust, epochs, anchor })
try {
  await saveDigestSeparately(index.head().digest)
  const server = await startFinalityServer({ observer: index, token })
  try {
    for await (const datagram of source) {
      const event = index.push(datagram)
      if (event === "counted" || event === "quorum")
        await saveDigestSeparately(index.head().digest)
    }
    const result = await fetchVerifiedFinality({
      baseURL: server.baseURL, token, trust: clientTrust, target
    })
    console.log(result.slot, result.blockId, result.scope)
  } finally {
    await server.close()
  }
} finally {
  try { await saveDigestSeparately(index.head().digest) }
  finally { index.close() }
}
```

Provide a secure digest store, your own datagram source, a random 32-byte bearer token as 64 lowercase hex characters and your independent client pins and block target. The Node-only service export in the full kit is `qavvi-agent-kit/solana/finality/service`.

- The local service binds only to `127.0.0.1`. It requires a matching Host and a bearer token and refuses requests with an Origin header. Keep the token private. Never embed it in a browser app.
- `GET /v1/finality/status` provides diagnostics. `GET /v1/finality/blocks/{slot}/{blockId}` returns a proof bundle, 404 for unseen targets or 409 for incomplete or different blocks. A halted observer cannot serve a proof.
- Browser apps can import `fetchVerifiedFinality` from the universal entry point and use their own trusted HTTPS origin serving this same bundle format. Pin the origin in application configuration. A server can observe requests or withhold votes. The client rejects redirects and limits the body to 64 MiB by default. Use smaller `maxBytes` and a worker for untrusted inputs. `timeoutMs` limits transport time, excluding synchronous verification.
- The index holds up to 262,144 verified votes with 4,096 partial votes in memory. Proofs still obey the portable archive limits. Use bounded capture windows. Preserve all evidence at capacity. SQLite operations and signature checks are synchronous. Run the collector in its own process.

## Stream votes and save evidence

Supply complete QUIC datagram payloads from your own transport. This verifier never opens a socket. This example takes one target at a time. Use the same verifier across blocks to retain progress.

```js
import { createFinalityVerifier } from "@qavvi/capsules/finality"

const verifier = createFinalityVerifier(trust)
for (const record of authenticatedRecords) verifier.addEpoch(record)

async function collect({ epoch, slot, blockId }, datagrams) {
  const watcher = verifier.watchBlock({ epoch, slot, blockId })
  for await (const bytes of datagrams) {
    if (watcher.push(bytes) === "quorum") {
      return { proof: watcher.exportProof(), status: verifier.status() }
    }
  }
  throw new Error("Stream ended before quorum")
}

for (const { block, datagrams } of sources) {
  const { proof, status } = await collect(block, datagrams)
  await archive(proof)
  if (status.missingEpoch) console.log("Waiting for epoch", status.missingEpoch)
}

// Only this call confirms a direct proof and all required preceding epochs.
const verifiedBlock = verifier.verifyBlock({ slot, blockId })
```

Call `collect` for the required blocks before calling `verifyBlock`. The streaming API uses Uint8Array keys and datagrams. It filters unrelated targets and accounts before reassembly. It drops invalid data, allows retransmission and stops accepting input after quorum. Use transport-level rate limits, timeouts and limits on concurrent watchers. Discard watchers after use.

- A vote has three v2 chunks with a 76-byte header and 1,080, 1,080 and 260 signature bytes. The local shred version must match. The signature covers the little-endian u64 slot followed by the block ID, using pure ML-DSA-44 with context `ALPENGLOW_PQF`.
- Count a distinct vote account once if admitted in both epochs and its signature verifies under its E key. Sum its weight separately in each epoch. In both tallies, five times signing stake must reach three times **all** admitted stake. The SDK uses integer arithmetic.
- `watcher.progress()` reports the tallies. A direct quorum can remain pending. `verifier.status()` reports the last verified block and first gap. A conflicting quorum at the same slot halts the verifier. Investigate the conflicting evidence before trusting further results.
- `pinNextEpoch(epoch, digest)` appends a separately authenticated pin without replacing earlier ones. Load its record with `addEpoch`. Use `releaseEpoch(epoch)` to free an old record and reload it from the original pin if late votes arrive.
- For strict batch checking, use `submitChunks({epoch, slot, blockId, chunks})` or `submitVotes({epoch, slot, blockId, votes})`. Inspect `directProofVerified` for quorum and always use `verifyBlock` for the final decision. Partial votes, duplicate accounts and bad signatures fail strict checking.
- `await verifier.verifyAncestor(target, descendant, authenticatedParent)` starts with a verified descendant. The callback must authenticate each child and return its immediate committed parent as `{slot, blockId}`. Supplying unverified RPC links defeats this check. Slots may skip, but they must decrease and the path must agree with any intervening direct proofs.

## Archive format and limits

A portable bundle contains exactly `revision` (the full pinned Git commit), `epochs` (ordered from activation) and `proofs` (one per recorded slot). Use canonical padded base64 for public keys and datagrams in JSON. Each exported proof includes `epoch`, `slot`, `blockId` and `chunks`. Retain at least one direct proof per earlier epoch and a direct proof for the exact target. Save all supporting epoch records and keep the independent trust file separate. Replay these on restart.

The SDK accepts up to 4,096 accounts per epoch and requires distinct public keys within an epoch to avoid ambiguous vote attribution. It caps pins, loaded validator rows, recorded slots and parent traversal at 65,536 each. The CLI caps proofs at 64 MiB and trust files at 5 MiB. These are SDK limits. For longer histories, use the streaming verifier, retain evidence on disk and release old records. Do not reset activation to skip missing evidence.
