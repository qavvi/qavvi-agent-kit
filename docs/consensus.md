# Verify Solana consensus without an RPC

[Open the verifier](https://qavvi.xyz/consensus) · [Inspect the synthetic fixture](https://github.com/qavvi/qavvi-agent-kit/tree/main/examples/solana/consensus-demo)

Given independently authenticated validator records, an expected block and your original signed transaction, Capsules checks whether the bytes are included on a chain that satisfies the pinned [SIMD-0772 draft](https://github.com/solana-foundation/solana-improvement-documents/blob/2d40958ce17c733d52a230d374ba1961734c3844/proposals/0772-post-quantum-consensus-safety.md). The verifier makes no RPC calls. The browser uses Noble. The offline CLI also requires a second implementation using Node’s [OpenSSL verifier with ML-DSA context support](https://nodejs.org/api/crypto.html#cryptoverifyalgorithm-data-key-signature-callback).

## Run the conformance example

Use Node 24.8 or newer with OpenSSL ML-DSA-44. In a clean directory install the archive once. Compare its [SHA-256](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/solana-capsules.sha256) with a separately trusted copy before installation.

```sh
curl -fsSL https://qavvi.xyz/sdk/qavvi-capsules-0.29.0.tgz -o qavvi-capsules-0.29.0.tgz
shasum -a 256 qavvi-capsules-0.29.0.tgz
npm install --ignore-scripts ./qavvi-capsules-0.29.0.tgz
node_modules/.bin/qavvi-verify-consensus --demo
```

The fixture has its own synthetic genesis, keys, validator history and transfer. Its signatures are real. No testnet or mainnet transaction was submitted. The payer signs using ML-DSA-44. Validator votes for epochs 10 and 12 arrive first. Epoch 12 remains pending until a direct proof arrives for epoch 11. The same signers cover 61 of 100 stake units in epoch 12 and 68 of 100 in epoch 13. A vote account changes key during the history. The verifier checks both recorded parent commitments from slot 1204 through 1202 to the exact payment block at 1200.

Look for `certificateAudit.agreement`, `verified.consensusVerifiedUnderPins` and `verified.transactionInclusionVerified`. The first compares independent vote verifiers, including intermediate decisions and stake sums. The last two checks use the SDK for block ancestry and transaction inclusion. The CLI exits with 1 for a failed check or 2 for invalid arguments, unreadable inputs or unavailable native verification. A missing engine never triggers single-engine approval.

## Verify an application transaction

1. Obtain `trust.json` from your authenticated validator history. [Bootstrap it from a replay export](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality-bootstrap.md). A checksum supplied by the proof sender cannot establish trust.
2. Keep `target.json` with a decimal string `slot` and a base58 `blockId` independently of the evidence. Use the block’s double Merkle root. Save your application’s complete signed transaction in `signed.bin`. Never supply a wallet key or seed.
3. Collect `proof.json` from a source that may be untrusted, or [assemble it from framed votes and ledger data](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/consensus-build.md). A direct proof contains exactly `bundle` and `inclusion`. An ancestor proof also contains `descendant` and ordered `links`. The SDK checks every parent commitment against the child ID, rejects skipped known direct proofs and requires an exact target match at or after the trusted activation slot.

```sh
node_modules/.bin/qavvi-verify-consensus --trust trust.json --target target.json \
  --wire signed.bin --proof proof.json --expect-genesis "$TRUSTED_GENESIS"
```

Supply your own genesis hash for CI. This flag also rejects the example network. For direct certificate bundles without transaction evidence use `qavvi-audit-consensus --trust trust.json --proof bundle.json --slot "$SLOT" --block-id "$BLOCK_ID"`. For ongoing monitoring use the [stateful observer and conflict checks](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality.md). A single archive cannot reveal withheld votes or other forks.

```js
import { verifyConsensusTransaction } from "@qavvi/capsules/finality";
import { readFileSync } from "node:fs";
const read = path => JSON.parse(readFileSync(path, "utf8"));
const result = await verifyConsensusTransaction({
  wire: readFileSync("signed.bin"), trust: read("trust.json"),
  target: read("target.json"), proof: read("proof.json")
});
console.log(result.location, result.certificate, result.transactionDigest);
```

This JavaScript example uses a single vote verifier. Run the CLI for the second implementation. Compare exact integers when making policy decisions. The web display truncates percentages to two decimal places. Files are bounded to 8,192 transaction bytes, 1 KiB for the target, 5 MiB for trust and 64 MiB for proof or replay. Treat vote captures, account data and neighboring transactions in shreds as sensitive. Run checks in a bounded worker or separate process.

## What a pass means

- Each supported transaction signature checks. The signed bytes occur at a parsed entry boundary in the target block. The verifier checks inclusion against the committed FEC roots and parent under the pinned [Agave block format](https://github.com/anza-xyz/agave/blob/a2d903634284021235b00e57da3e26633c6046ad/ledger/src/blockstore.rs#L2240-L2282).
- Distinct validators admitted in both epochs cover at least 60% of **all** admitted stake in each. The proof chain includes a direct certificate in every preceding epoch since the configured activation. These decisions assume authentic stake and keys, deterministic replay and the draft’s safety assumptions. Operators must check the actual feature gates and deployed protocol revision.
- The proof does not establish live network activation, ledger availability, the latest block, leader identity, successful execution or settlement. The SDK cannot infer votes from an RPC confirmation or transaction signature. Keep [execution evidence](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality-settlement.md) independent. For the settlement APIs, supply `descendant` and `links` with the same bundle and inclusion when relying on a later direct proof. Only trusted bank replay or a separately pinned replay attestation supplies execution evidence.

For deployment, obtain trustworthy validator replay exports and raw post-quantum vote captures for the relevant cluster. Validate registration, selection and voting activation against the deployed client. Recheck wire formats and interoperability when the draft changes. Until then the bundled sample is a conformance exercise.
