# Check a project's signed history

A project changes its links or rotates its signing key. How can a holder tell whether its earlier records still match the ones they saw? Save a small checkpoint locally. On the next visit, verify a fresh export against that checkpoint. You need no wallet or access to a private key.

Capsules 0.36.0 includes the `qavvi-project-history` CLI, the `@qavvi/capsules/project-history` SDK and four public sample files. You can [check an archived creator](#replay-an-archived-account-file-in-the-cli) or [require a signed fee allocation](#require-the-signed-fee-allocation-in-ci) offline.

Use Node.js 22.13 or newer on macOS or Linux. Install the package in a trusted project directory and run the examples there.

```sh
npm install --save-exact @qavvi/capsules@0.36.0
```

In an Agent Kit checkout with dependencies installed, use `node cli/project-history.mjs` in place of `npx --no-install qavvi-project-history`, import from `qavvi-agent-kit/solana/project-history` and remove the `node_modules/@qavvi/capsules/` prefix from file paths.

## Check Qavvi's registration

Replay the [public Qavvi registration](../tests/fixtures/project-qavvi.json). This archived record came from the public Launchpad project endpoint on December 24, 2026. The fixture keeps the two signatures and their signed content. It omits the service's separate observations about the creator.

```sh
mint=F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump
npx --no-install qavvi-project-history node_modules/@qavvi/capsules/tests/fixtures/project-qavvi.json \
  --mint "$mint" \
  --creator 9FxqcJj9iZJsXjH7AEXK9Awkz6GJBEgfxjqtqcTevSZP \
  --key e9bd56f3a8f641be20660b3a5723c7901df7f0809014f93d7337f4141ffa74fd \
  --save-checkpoint qavvi-first.json
```

Expect `baseline`, one registration and head hash `3b7b259f5680c6afe2faf5c9bd04132d96a021175c93e046a1d02d29ccfeb46f`. The example pins reproduce this archive. For a real decision, obtain the mint, creator and initial ML-DSA-65 key fingerprint from sources you trust independently. A project can sign false claims. Keeping a checkpoint helps you recognize subsequent changes.

Open the project in [Qavvi Launchpad](https://launchpad.qavvi.xyz), choose **Download history**, and save the public export as `latest.json`. Compare it without a network connection.

```sh
npx --no-install qavvi-project-history latest.json --mint "$mint" --checkpoint qavvi-first.json
```

| Result | What to do |
| --- | --- |
| `baseline` | Check the identity before trusting this first observation. |
| `unchanged` | The export ends at the saved record. A newer record could still exist elsewhere. |
| `advanced` | The old history is intact. Inspect every new update, signing key change or treasury approval before saving a new checkpoint. |
| `shorter` | The export stops before your checkpoint. Retain your copy and obtain the missing records. |
| `diverged` | A signed identity or pinned record conflicts with your copy. Keep both exports and investigate. |

The last two statuses exit with code 1 and return no replacement checkpoint. Missing links, invalid signatures, partial pages, unsupported evidence and mismatched explicit pins also exit with code 1. Bad arguments exit with code 2. By default, all other statuses exit with code 0, including `advanced`. To require review of every change, add `--require-unchanged`.

Use `--save-checkpoint new-file.json` only after review. The command creates a new file and refuses to overwrite an existing file. Store the checkpoint somewhere the project cannot write. Anyone able to replace your checkpoint can replace your baseline. Keep the original export if you need to inspect previous content.

### Which checkpoint fields disagree?

`verifyProjectHistory` and the default CLI report include `conflictFields` only when the status is `diverged`. The list contains names in the order below and never includes the saved values.

| Field | What disagrees |
| --- | --- |
| `creator` | The wallet that signed the first record. |
| `firstHash` | The hash of the launch or registration record. |
| `initialFingerprint` | The first project key's fingerprint. |
| `headHash` | The signed record hash at the saved sequence. |
| `activeFingerprint` | The project key in effect immediately after that record, including any rotation there. |

For example, `["headHash"]` means the record at the saved position differs even though the key still matches. The first difference may be earlier. Keep the checkpoint and compare both full exports with `--reference` to locate it.

At sequence zero, the first hash and initial key cover the last two checks. If the export ends before the saved record, only its starting identity can conflict. A matching start alone gives `shorter`. Invalid signatures and mismatched explicit creator or key pins fail without a report. The strict CI decision and the two-export comparison keep their existing output.

## Compare two signed exports

You saved five records. A new export contains only two. The checkpoint alone can tell you the file stops early. Keep the original export alongside your checkpoint to find out whether those two records actually match.

```sh
npx --no-install qavvi-project-history latest.json --mint "$mint" \
  --checkpoint qavvi-first.json --reference node_modules/@qavvi/capsules/tests/fixtures/project-qavvi.json
```

Here the archived registration is the original. For your own project, substitute the export you saved at the exact checkpoint, the checkpoint itself and the independently known mint. Each history file can be up to 32 MiB. The verifier checks the original against the checkpoint and verifies both signed histories through their last records. An invalid signature anywhere, a wrong mint, or a reference that ends even one record before or after the checkpoint fails the check without a partial report.

| Result | Meaning |
| --- | --- |
| `unchanged` | All signed records match and both exports end together. |
| `advanced` | The new export contains the entire original plus additional signed records. |
| `shorter` | Every supplied record matches the beginning of the original. Later records are missing. |
| `diverged` | The two exports have different signed records at the same position, even if one export is shorter. |

`sharedRecords` counts matching records from the start. For a fork at the second record, it is `1` and `firstDifference.sequence` is `1` because numbering starts at zero. Compare `referenceHash` and `candidateHash` at that position in the respective exports. With no conflicting pair, `firstDifference` is `null`. Unsigned registry metadata never changes the signed status or the saved checkpoint.

When both exports start with the same signed launch, `launchClaims` shows the slot and transaction fee in lamports reported by each file. The signed records can be `unchanged` while the reported fee differs. A later fork still permits comparison of the shared launch. Registrations and histories with different first records omit `launchClaims`.

For a shared sponsored launch, check `launchClaims.sponsoredBalances`. Each flag compares the same accounts across the two files. `preChanged` checks starting balances and `postChanged` checks ending balances. Neither flag reports amounts or addresses. If both files show the same starting balances and sponsor debit but distribute the deposits differently, only `postChanged` is true. An inconsistent sponsor debit still fails verification.

For example, one file might report a fee of 10,000 lamports and the other 10,001.

```json
{
  "reference": { "slot": 485011906, "feeLamports": 10000 },
  "candidate": { "slot": 485011906, "feeLamports": 10001 },
  "slotChanged": false,
  "feeChanged": true,
  "executionVerified": false
}
```

This example changes the fee in a local copy. Neither file establishes what Solana charged. Even two identical claims can be wrong. To check the launch, compare each export with a separate Solana observation using `compareProjectLaunchObservation`.

```js
import { compareProjectHistories } from "@qavvi/capsules/project-history";

const result = compareProjectHistories(originalExport, latestExport, {
  expectedMint,
  checkpoint,
});
if (result.status === "diverged") {
  const { sequence, referenceHash, candidateHash } = result.firstDifference;
  console.log(sequence, referenceHash, candidateHash);
}
const claims = result.launchClaims;
const balances = claims?.sponsoredBalances;
if (
  claims?.slotChanged ||
  claims?.feeChanged ||
  balances?.preChanged ||
  balances?.postChanged
) {
  console.log("Check the original and latest exports against Solana");
}
```

This mode returns no replacement checkpoint and never selects a winning history. Preserve both exports if they conflict. It cannot establish freshness, launch execution, current authority or treasury settlement. With `--reference`, only `unchanged` exits 0, even if the unsigned claims differ. Signed changes and verification failures exit 1. Argument errors exit 2. Use this mode separately from `--save-checkpoint` and `--require-unchanged`.

## Require review in CI

Suppose an app displays a project's website. Even a correctly signed change to that link should get a human review before the app ships it. Give the job a previously approved checkpoint and mint from outside the candidate's control. Try the archived registration against the checkpoint saved above.

```sh
npx --no-install qavvi-project-history node_modules/@qavvi/capsules/tests/fixtures/project-qavvi.json \
  --mint "$mint" --checkpoint qavvi-first.json --require-unchanged
```

The exact match exits 0 and prints one line.

```json
{"status":"unchanged","allowed":true,"records":1,"pinnedRecords":1,"changes":{"updates":0,"linkChanges":0,"rotations":0,"treasuryApprovals":0}}
```

Only `unchanged` passes. A valid extension, shorter export or signed fork exits 1. Missing files, invalid signatures and malformed data fail with a fixed diagnostic. Missing required arguments, repeated options and any attempt to use `--save-checkpoint` in this mode exit 2. Fail the job on every nonzero exit, timeout or missing result.

Counts describe **only** a verified extension. An update with a new nonempty link increments both `updates` and `linkChanges`. A rotation changes the signing key. A treasury approval says nothing about whether funds moved. A fork can have zero reported changes and still fail. The check emits no links, messages, addresses or replacement pin.

For your own CI job, keep the verifier, job definition, expected mint and checkpoint under separate review. Supply only the candidate export as a regular file in a runner-controlled directory. Never run code from the candidate, install its dependencies or let it replace a parent directory with a symlink. Run the command directly and propagate its exit status.

For an application, call the same policy through the SDK. Treat an exception as a failed check.

```js
import { checkProjectHistoryPin } from "@qavvi/capsules/project-history";

const decision = checkProjectHistoryPin(exportedHistory, { expectedMint, checkpoint });
if (!decision.allowed) throw new Error("Project history requires review.");
```

**After a block**, preserve the previous checkpoint. Inspect the same immutable export with the ordinary comparison command and review each new signed record. For an approved extension, save to a new file in a trusted directory, verify the reviewed tip hash and promote that file through a separate approval. For a shorter or conflicting history, investigate the source before accepting any replacement.

The policy compares signed content. A source can replay the accepted export and hide a later update. Unsigned registry metadata can also change independently. Check freshness, launch execution, current authority and settlement separately.

### GitHub Actions

Put the candidate export in `project-history.json` at your repository root. Set two repository variables under trusted maintainer control. `QAVVI_PROJECT_MINT` holds the expected public mint. `QAVVI_PROJECT_CHECKPOINT` holds the reviewed checkpoint JSON itself, up to 4 KiB. Both are public data. Missing values fail the check.

Review the [pinned action](https://github.com/qavvi/qavvi-agent-kit/tree/addcd5642e17cff857c896e9c7e430940820fae7/actions/project-history) before adding this job. Protect the workflow independently from the proposed change. For example, require maintainer review of workflow edits before merge. A proposed change that can replace its own check could also skip verification. Follow GitHub's [secure use guidance](https://docs.github.com/en/actions/reference/security/secure-use).

```yaml
name: Signed project history
on: pull_request
permissions:
  contents: read
jobs:
  compare:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38
        with:
          node-version: "24.22.1"
          package-manager-cache: false
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803
        with:
          persist-credentials: false
          sparse-checkout: /project-history.json
          sparse-checkout-cone-mode: false
      - uses: qavvi/qavvi-agent-kit/actions/project-history@addcd5642e17cff857c896e9c7e430940820fae7
        with:
          mint: ${{ vars.QAVVI_PROJECT_MINT }}
          checkpoint: ${{ vars.QAVVI_PROJECT_CHECKPOINT }}
```

Use a clean Linux runner with Bash, Node 22 or 24 and npm. The default `history` policy accepts one regular file at the workspace root. It rejects account inputs. To change its name, update both `sparse-checkout` and the action's `history` input. Do not load an action from the candidate checkout. The pinned action installs its locked dependencies in a temporary directory with install scripts disabled. Verification uses local data and needs no RPC, wallet, secrets or write permission. For a fully offline job, preinstall the trusted kit and use the CLI above.

### Verify a signed fee allocation in GitHub Actions

Use `policy: signed-split` to require both the exact history and the [signed 90/10 allocation](#require-the-signed-fee-allocation-in-ci) at an archived slot. This policy is available in the pinned review commit below. Older revisions can ignore unfamiliar inputs. The last step checks which policy actually passed.

Add the original [account snapshot](#replay-an-archived-account-file-in-the-cli) as `project-accounts.json` beside the candidate export. Keep its exact bytes, including line endings. In addition to the two protected variables above, set `QAVVI_AUTHORITY_SHA256` to the independently approved lowercase SHA-256 digest and `QAVVI_MINIMUM_SLOT` to a positive decimal slot. Keep the workflow, all four variables and the action revision under maintainer control. Never derive the approved digest or checkpoint from the candidate files.

```yaml
name: Signed project allocation
on: pull_request
permissions:
  contents: read
jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38
        with:
          node-version: "24.22.1"
          package-manager-cache: false
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803
        with:
          persist-credentials: false
          sparse-checkout: |
            /project-history.json
            /project-accounts.json
          sparse-checkout-cone-mode: false
      - id: allocation
        uses: qavvi/qavvi-agent-kit/actions/project-history@addcd5642e17cff857c896e9c7e430940820fae7
        with:
          policy: signed-split
          mint: ${{ vars.QAVVI_PROJECT_MINT }}
          checkpoint: ${{ vars.QAVVI_PROJECT_CHECKPOINT }}
          authority-file: project-accounts.json
          authority-sha256: ${{ vars.QAVVI_AUTHORITY_SHA256 }}
          minimum-slot: ${{ vars.QAVVI_MINIMUM_SLOT }}
      - name: Confirm the allocation policy ran
        env:
          VERIFIED_POLICY: ${{ steps.allocation.outputs.policy }}
        run: test "$VERIFIED_POLICY" = signed-split
```

The action accepts two distinct regular files at the workspace root. Missing settings, symlinks, stale slots, invalid signatures and incomplete evidence fail the job. A registration without a signed split fails even if its creator matches. A matching allocation can pass with `admin-revoked`. The result describes the reported configuration at that slot. It cannot establish current control, execution, payouts, buybacks or consensus.

## Import history and checkpoint files

Import `parseProjectHistory` and `parseProjectCheckpoint` from `@qavvi/capsules/project-history`. The CLI also checks raw files.

Pass the original UTF-8 bytes as a `Uint8Array` or Node `Buffer`. Ordinary `JSON.parse` and `Response.json()` may discard duplicate keys or round numbers before the verifier sees them. When handling uploads, cap the stream before buffering it. The history limit is 32 MiB and the checkpoint limit is 4 KiB.

After saving `qavvi-first.json` in the registration example, compare it with the bundled registration.

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
import {
  parseProjectCheckpoint,
  parseProjectHistory,
  verifyProjectHistory,
} from "@qavvi/capsules/project-history";

const expectedMint = "F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump";
const checkpoint = parseProjectCheckpoint(readFileSync("qavvi-first.json"), expectedMint);
const history = parseProjectHistory(readFileSync("node_modules/@qavvi/capsules/tests/fixtures/project-qavvi.json"));
const report = verifyProjectHistory(history, { expectedMint, checkpoint });
console.log(report.status, report.records, report.chainStateVerified);
JS
```

Expect `unchanged 1 false`. The parser checks the history file format and row count. Only the verifier checks the signatures and record order. A checkpoint must match the expected mint and come from a source you trust separately. Anyone can construct a correctly formatted checkpoint.

Keep the saved checkpoint on any error. Never fall back to a first visit when a saved file fails to load. If the report shows new records, inspect them and ask for approval before replacing the checkpoint. For an automated gate, use `checkProjectHistoryPin` with the same inputs.

## Integrate the verifier

```js
import { verifyProjectHistory } from "@qavvi/capsules/project-history";

const report = verifyProjectHistory(exportedHistory, {
  expectedMint,
  expectedCreator,
  initialFingerprint,
  checkpoint,
});
if (report.status === "advanced") {
  for (const change of report.changes) {
    console.log(change.sequence, change.kind, change.hash);
  }
}
```

Only `expectedMint` is required. Omit optional properties when absent. Pass plain data parsed from JSON. Store a trusted copy of `report.checkpoint` separately from the export. The verifier never writes files, contacts the registry or follows project links.

- **Updates** include the SHA-256 of the full signed text and, when present, the exact HTTPS link. `linkChanged` compares a nonempty link with the last nonempty one, starting with the registration or launch. An omitted link on an update leaves the previous comparison point intact. Inspect the signed row at `change.sequence` in the same immutable export. Treat content as untrusted text.
- **Rotations** identify the outgoing and incoming project keys by SHA-256. The current project key and creator sign the rotation. The next record must use the new key.
- **Treasury approvals** identify the recipient, transfer amount, network fee, expiry, receipt hash and transaction message hash. The SDK and default CLI report show the signed network fee in `feeLamports` separately from the transfer amount.

For example, the signed treasury approval in the five-record fixture specifies `lamports: "25000"` and `feeLamports: "5000"`. Both are decimal strings. The project approved a transfer of 25,000 lamports with a 5,000 lamport fee. `settled` remains `null`. Check the finalized transaction separately to determine what actually moved and which fee was charged.

The fee on a treasury change is part of the signed record. The launch fees under `launchClaims` in a two-export comparison come from unsigned execution metadata. The strict CI check reports only the number of new treasury approvals.

The CLI accepts regular UTF-8 JSON files up to 32 MiB for histories and 4 KiB for checkpoints. Use JSON as serialized by the browser, optionally pretty printed. Duplicate fields, alternate escape spellings and lossy numbers are rejected. The verifier accepts 1 to 4,096 contiguous rows starting at sequence zero. Supply a complete export with `mint` and `rows`. An API page marked `more: true` is incomplete.

The byte and record limits are independent. Key rotations can make an export exceed 32 MiB before it reaches 4,096 records. Keep the original file intact. Removing signed rows changes what the verifier can establish.

## Measure local verification

From the [Agent Kit source checkout](../scripts/benchmark-project-history.mjs) with dependencies installed, measure one file using an independently known mint. Each invocation runs in a fresh Node process. It reads local data, checks the signed records and prints counts, timings and peak process memory. It never saves a checkpoint.

```sh
node scripts/benchmark-project-history.mjs tests/fixtures/project-qavvi.json \
  --mint F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump
node scripts/benchmark-project-history.mjs --batch 4096
node scripts/benchmark-project-history.mjs --boundary
node scripts/benchmark-project-history.mjs --compare-boundary
```

| Workload | What the measurement covers |
| --- | --- |
| Single export | One linked history. Replace the file and mint together to measure your own export. Invalid evidence exits nonzero. |
| Independent fixture replays | The batch above checks the signed five-record fixture 819 times and its first record once. That is 4,096 record checks across 820 separate histories. The longest linked history is five records. |
| Broken link rejection | A 32 MiB JSON file with 4,096 rows is constructed in memory. The script verifies the five-row prefix separately and requires rejection of the repeated update at sequence five. This measures input handling and early rejection. |
| Two-export comparison | Two 32 MiB exports contain the same five signed records and different large unsigned metadata strings. The script requires an unchanged comparison against a checkpoint from the known fixture. The timed comparison checks ten records in total. The longest history is five. |

`parseMs` covers decoding, structural limits and canonical JSON checks. `verifyMs` covers signature and history checks. `rejectMs` times only the failing verification. File reads, input construction and module loading are outside these timers. `peakRssKiB` includes the entire process, including setup. Compare like workloads on the same machine and Node version. Only the single-export mode measures how long it takes to verify a specific project from start to tip.

When sizing a CI runner for `--reference`, run `--compare-boundary` in several fresh processes. The parser checks long keys and values in bounded chunks when they need escaping. Both parsed exports still occupy memory during comparison. The 32 MiB limit applies to each input file, and peak process memory can be much higher.

## Reproduce a mainnet comparison

The [archived launch and RPC observation](../tests/fixtures/project-mainnet-observation.json) contain the public signed record and the fields needed from a separate [getTransaction result](https://solana.com/docs/rpc/http/gettransaction). The read used base64, finalized commitment and maximum transaction version 0 on December 24, 2026 UTC. The export's fee and slot are unsigned. Compare them with a separately selected RPC.

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
import { compareProjectLaunchObservation } from "@qavvi/capsules/project-history";

const sample = JSON.parse(readFileSync("node_modules/@qavvi/capsules/tests/fixtures/project-mainnet-observation.json", "utf8"));
const result = compareProjectLaunchObservation(sample.export, {
  expectedMint: "3Wzia7X6653AeA1d4Cbpkk9cGMBoyDLVCpGa8vDQavvi",
}, sample.evidence);
console.log(result.signature, result.slot, result.feeLamports);
JS
```

This [transaction on Solana Explorer](https://explorer.solana.com/tx/mVGrFzsiUoUuAX1Vwx8AbLMVGWzp5YgV5izudtvrod6R4yt16cVbCcZ9DmrEGTeSfWuDKTPW9KaV1YD5UmViGxJ) was reported at slot 485011906 with a fee of 10,000 lamports. The archived response is reproducible evidence of a point-in-time comparison. A public export can be incomplete or stale.

For a fresh read, the [optional Node example](../examples/solana/project-observation.mjs) takes a previously downloaded launch export. Only use a public record you intend to disclose. The RPC receives your IP address and the launch signature.

```js
import { observeProjectLaunch } from "./node_modules/@qavvi/capsules/examples/solana/project-observation.mjs";

const result = await observeProjectLaunch(exportedHistory, { expectedMint }, {
  endpoint: "https://api.mainnet-beta.solana.com",
});
```

The helper checks the launch before the first request and again after the response. Use plain data for the transport settings. Pass only `endpoint` and, for a custom reader, an optional `fetchImpl` function. Both requests share a ten-second deadline. A failed check stops without retrying or changing your checkpoint.

Both Node readers check the raw RPC response before comparing it with your export. They reject duplicate JSON fields, including escaped names that decode to the same key, and nesting beyond 32 levels. A conflicting genesis response stops the second request. Slots, fees, numeric transaction versions, account sizes and sponsored balances must use plain unsigned integers within JavaScript’s safe range. A fraction or exponent that rounds to the expected value fails the check. Unrelated fields such as a large rent epoch or a decimal display amount do not affect it.

These checks apply to the optional Node transport. A custom reader must check the original response bytes itself. Once a parser has discarded a duplicate field or rounded a number, the SDK cannot recover the original value. Run `node --test tests/project-rpc-json.test.mjs` from the Agent Kit checkout for offline examples.

### Check inputs across an asynchronous read

If your app supplies its own RPC reader, prepare the comparison **before** sending a request. The SDK checks the signed history, pins, exact transaction bytes, claimed slot and fee, and both balance vectors for sponsored launches. Keep the export and options unchanged until the response arrives. A difference between the initial and final checks fails even if the final export matches the RPC. Unrelated log messages and timestamps do not affect the result.

Replay the sequence offline. The fixture supplies the archived response in place of your RPC reader.

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
import { prepareProjectLaunchObservation } from "@qavvi/capsules/project-history";

const sample = JSON.parse(readFileSync("node_modules/@qavvi/capsules/tests/fixtures/project-mainnet-observation.json", "utf8"));
const pending = prepareProjectLaunchObservation(sample.export, {
  expectedMint: "3Wzia7X6653AeA1d4Cbpkk9cGMBoyDLVCpGa8vDQavvi",
});
console.log(pending.signature);
const evidence = await Promise.resolve(sample.evidence);
const result = pending.compare(evidence);
console.log(result.slot, result.feeLamports, result.consensusVerified);
JS
```

Expect `485011906 10000 false`. The prepared object retains references to the export and options for the second check. Discard it after use. It cannot track temporary edits reverted before that check. Preparation and comparison are local operations and cannot establish independent consensus.

For a different RPC, obtain [getGenesisHash](https://solana.com/docs/rpc/http/getgenesishash) and the finalized base64 transaction through your own trusted transport. Use `pending.signature` for the transaction lookup. Pass the two result values to `pending.compare({ genesisHash, transaction })`. If you already have the response, `compareProjectLaunchObservation` checks only the inputs you supply at that time. A missing or failed transaction, different wire bytes, wrong cluster, different slot, fee, version or resolved lookup accounts fails the comparison. Sponsored records also require matching pre- and post-balances. Reusing the registry's own response for both sides provides no independent evidence.

## Compare the creator and fee split

A project can have a valid signed history after its creator role changes. Check the role at a specific Solana slot before relying on it. Keep that result separate from the launch transaction check.

Replay these two public mainnet observations offline. Both archives use finalized reads at slot 485596323 on December 25, 2026 UTC.

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
import { compareProjectAuthorityObservation } from "@qavvi/capsules/project-history";

const read = name => JSON.parse(readFileSync("node_modules/@qavvi/capsules/tests/fixtures/project-" + name + ".json", "utf8"));
for (const [bundle, expectedMint, archive] of [
  [read("qavvi"), "F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump", "authority-direct"],
  [read("mainnet-observation").export, "3Wzia7X6653AeA1d4Cbpkk9cGMBoyDLVCpGa8vDQavvi", "authority-shared"],
]) {
  const result = compareProjectAuthorityObservation(bundle, { expectedMint }, read(archive), 485596323);
  console.log(result.slot, result.status, result.role ?? result.reason, result.signedSplitStatus);
}
JS
```

| Project | Creator comparison | Signed split |
| --- | --- | --- |
| [Qavvi registration](../tests/fixtures/project-authority-direct.json) | `match` with the `curve-creator` at that slot | `not-declared` |
| [Launch with fee sharing](../tests/fixtures/project-authority-shared.json) | `unavailable` because the stored admin was revoked | `match` for the signed 90/10 allocation |

The second record shows why these checks are separate. The original wallet still receives a share and appears in the admin field. Revocation prevents counting it as an active sharing admin. A matching allocation says nothing about fees earned, distributed, spent or burned.

For a fresh read, choose a recent finalized slot independently and pass it as `minimumSlot`. Reusing the archive slot would allow a stale response. The [optional Node helper](../examples/solana/project-observation.mjs) sends your IP and the two public account addresses to the selected RPC. It supports only the public mainnet origin.

```js
import { observeProjectAuthority } from "./node_modules/@qavvi/capsules/examples/solana/project-observation.mjs";

const result = await observeProjectAuthority(exportedHistory, { expectedMint, checkpoint }, {
  endpoint: "https://api.mainnet-beta.solana.com",
  minimumSlot,
});
```

For your own RPC, prepare the comparison **before** starting the read. The SDK checks the signed history and captures the explicit pins, the checkpoint and any launch evidence. It also derives the two addresses in request order. Both the SDK and the Node helper reject changed inputs at comparison time, even if a saved checkpoint implies the same creator or key. Fingerprint case, timestamps and unrelated metadata do not affect this check.

Try it offline with the archived registration. Use an independently chosen slot floor for a fresh check.

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
import { prepareProjectAuthorityObservation } from "@qavvi/capsules/project-history";

const read = name => JSON.parse(readFileSync("node_modules/@qavvi/capsules/tests/fixtures/project-" + name + ".json", "utf8"));
const expectedMint = "F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump";
const pending = prepareProjectAuthorityObservation(read("qavvi"), { expectedMint }, 485596323);
const result = pending.compare(read("authority-direct"));
console.log(result.slot, result.status, result.consensusVerified);
JS
```

Expect `485596323 match false`. For a live comparison, first call [getGenesisHash](https://solana.com/docs/rpc/http/getgenesishash) and check the network. Then fetch both accounts in the order given by `pending.addresses` in **one** [getMultipleAccounts](https://solana.com/docs/rpc/http/getmultipleaccounts) call with `{ commitment: "finalized", encoding: "base64", minContextSlot: pending.minimumSlot }`. Pass the full result with context and value to `pending.compare({ genesisHash, addresses: pending.addresses, accounts })`. Keep the original export and pins unchanged. Discard the prepared object after use. An edit reverted before comparison cannot be detected.

The provider supplies the address order, finality and account bytes. A match does not establish consensus, prove launch execution or guarantee the latest state. Use `compareProjectAuthorityObservation` for evidence you already have.

- **Creator.** `match` or `mismatch` compares the signed creator to the curve's direct creator or the active, unrevoked version 2 sharing admin. Check `role` to see which field was compared. This is a public address comparison. It cannot establish possession of a private key, mint authority or treasury control.
- **Unavailable.** Missing accounts, holder rewards, unsupported signer addresses, paused or legacy sharing, and revoked admins yield `unavailable` with a reason. Never substitute a fee recipient. A detached sharing account cannot override the curve creator.
- **Allocation.** `signedSplitStatus` compares both addresses and exact shares against a linked, active version 2 configuration with revoked admin and a SOL quote. An absent required account yields `unavailable`. Registrations and legacy launches have no signed allocation and yield `not-declared`.
- **Rejected input.** Invalid history, rollback, divergence, stale observations, wrong cluster, malformed shares and unsupported layouts throw. Keep the previous checkpoint on any failure. The supported account fields follow the Pump [curve](https://github.com/pump-fun/pump-public-docs/blob/main/idl/pump.json) and [sharing](https://github.com/pump-fun/pump-public-docs/blob/main/idl/pump_fees.json) definitions. Recheck compatibility before adopting new account versions.

### Replay an archived account file in the CLI

Use the reviewed `qavvi-first.json` checkpoint from [the registration example](#check-qavvis-registration). With `--authority-file`, the CLI checks the creator by default. It also requires a match for any signed fee allocation. The registration below declares no allocation.

```sh
npx --no-install qavvi-project-history node_modules/@qavvi/capsules/tests/fixtures/project-qavvi.json \
  --mint F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump \
  --checkpoint qavvi-first.json \
  --authority-file node_modules/@qavvi/capsules/tests/fixtures/project-authority-direct.json \
  --authority-sha256 1b039561290b34199d47903a7c53142568c3d47dae52637a7893097fedc84b0f \
  --minimum-slot 485596323
```

Expect exit 0, `status: "match"`, `role: "curve-creator"` and `signedSplitStatus: "not-declared"`. The CLI verifies both signatures on each record and requires the exact signed head. It hashes the original account file once and parses those same bytes. Even adding a newline changes the digest. The check makes no network requests and writes no files.

For your own project, approve the checkpoint, mint, account file digest and slot floor independently of the candidate files. Use 64 lowercase hexadecimal digits for `--authority-sha256` and a positive decimal integer up to `9007199254740991` without leading zeros for `--minimum-slot`. A digest supplied alongside an untrusted download cannot authenticate its contents. The slot floor checks the reported slot only. The RPC still supplies the ordering and data, and a curve account has no embedded mint to authenticate an unlabelled substitution.

Use the UTF-8 JSON shape in the [direct archive](../tests/fixtures/project-authority-direct.json). The top-level fields are `genesisHash`, `addresses` and `accounts`. Save one mainnet `getMultipleAccounts` result in `accounts`, including `context.slot` and `value`. Preserve the request order in `addresses`, with the curve immediately followed by its sharing configuration for each mint. Keep missing values as `null`. The CLI accepts up to 50 pairs in a 256 KiB regular file. It checks distinct addresses, lengths and any supplied account labels across the batch, then decodes only the selected mint's pair.

| Exit | Default creator check |
| --- | --- |
| 0 | The archived creator matches and any signed split matches. |
| 1 with JSON | The creator or a declared split differs or is unavailable. Read `status`, `role`, `reason` and `signedSplitStatus` separately. |
| 1 without JSON | A file, digest, pin, signature, layout, network or slot check failed. An otherwise valid extension of the pin also fails. |
| 2 | Invalid arguments. Supply all three authority options together with `--mint` and `--checkpoint`. Omit `--reference`, `--require-unchanged` and `--save-checkpoint`. |

### Require the signed fee allocation in CI

Add `--require-signed-split` to the full set of authority inputs to base the decision on the allocation at the archived slot. Only this authority mode adds `policy` and `allowed` to the report. Read `allowed` for the decision and `status` for the creator comparison. A matching split requires a revoked admin, so a project can pass this check while its creator role is unavailable.

This stand-alone offline example pairs the [archived launch](../tests/fixtures/project-mainnet-observation.json) with the [archived accounts](../tests/fixtures/project-authority-shared.json). It writes the signed export and a fixed example checkpoint to a temporary directory. For a real check, keep the trusted checkpoint, mint, slot floor, digest and verifier outside the proposed change. Never generate a new baseline from the submission.

```sh
(
set -eu
scratch=$(mktemp -d)
trap 'rm -f "$scratch/history.json" "$scratch/pin.json" && rmdir "$scratch"' EXIT
mint=3Wzia7X6653AeA1d4Cbpkk9cGMBoyDLVCpGa8vDQavvi
node - "$scratch" "$mint" <<'JS'
const fs = require('node:fs')
const [, , dir, mint] = process.argv
const sample = JSON.parse(fs.readFileSync('node_modules/@qavvi/capsules/tests/fixtures/project-mainnet-observation.json', 'utf8'))
const key = '763d84f40b3af3a02961aaacf5aee6a63acbe2742d9fd83b5a13b3d0c0a9a608'
const hash = 'fd78be75a6e336d669cd51a1b5af550238ce79bda1e07c163ffe16d61532ffa6'
fs.writeFileSync(dir + '/history.json', JSON.stringify(sample.export), {flag: 'wx'})
fs.writeFileSync(dir + '/pin.json', JSON.stringify({
  format: 'qavvi.project-checkpoint.v1', mint, sequence: 0,
  creator: 'HzCDX3fjoHh2sQjJ5nBUA5Q62TKnJMKGaDKh8eRS8npz',
  firstHash: hash, headHash: hash, initialFingerprint: key, activeFingerprint: key
}), {flag: 'wx'})
JS
npx --no-install qavvi-project-history "$scratch/history.json" --mint "$mint" \
  --checkpoint "$scratch/pin.json" --require-signed-split \
  --authority-file node_modules/@qavvi/capsules/tests/fixtures/project-authority-shared.json \
  --authority-sha256 acd98bfb873a06af74eee17caaa55537adda5e343b71bb1d251ffc95806eb52d \
  --minimum-slot 485596323
)
```

Expect exit 0, `policy: "signed-split"`, `allowed: true` and `signedSplitStatus: "match"`. The creator fields still read `status: "unavailable"`, `role: null` and `reason: "admin-revoked"`. Omitting the flag on the same files gives exit 1 under the default creator check.

The allocation check requires the exact signed head and a linked, active version 2 SOL configuration with revoked admin and no holder rewards. The configuration must assign 90% to the creator and 10% to the signed recipient, in either order. A missing declaration (including a registration), unavailable accounts or a mismatch returns `allowed: false` and exit 1. Invalid inputs still fail without a decision. In CI, fail on any nonzero exit. The [GitHub Action](#verify-a-signed-fee-allocation-in-github-actions) uses this allocation check only when you explicitly select `signed-split`.

This result concerns configuration at one reported slot. It proves neither a payout nor present control, launch execution, settlement or consensus.

## What the evidence covers

Each record commits to the canonical v1 payload. The verifier checks the creator's Ed25519 and the project's ML-DSA-65 signatures, signers, previous hashes and sequence. Record positions establish order. The check cannot establish trusted wall-clock times, the absence of later records or which branch of two signed histories is authoritative.

A launch also binds the initial project fingerprint to a metadata URI in a signed Solana transaction. The decoder checks the transaction ID, message hash, signatures, account order and privileges, instruction arguments and supported fee split, creator purchase or sponsor terms. Legacy and version 0 layouts each support plain, creator purchase and sponsored launches. The offline decoder uses pinned lookup entries. The optional RPC comparison checks the resolved entries from the supplied transaction.

An existing token registration has no launch transaction to bind. Check the creator's current on-chain authority separately. The post-quantum signature covers project records. The Solana transaction signatures checked here use Ed25519. A matching RPC observation still relies on the selected node. None of these checks establish consensus, ongoing ownership, treasury settlement, link safety or token quality.

Run `node --test tests/project-*.test.mjs` in the repository to exercise the public archives and synthetic signed histories. The synthetic branches, rotations, approvals and six launch profiles were created offline. No keys or transactions need to be submitted.
