// Reconstruct *synthetic* replay metadata for the consensus fixture only.
// A production replay export and its pin must come from trusted validator
// replay. A proof supplier cannot establish the verifier's trust root.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import bs58 from "bs58";
import { bootstrapFinality } from "../src/capsules/finality-bootstrap.js";
import { deriveFinalityRegistration } from "../src/capsules/finality-stake.js";

const dir = new URL("../examples/solana/consensus-demo/", import.meta.url);
const read = async (name) =>
  JSON.parse(await readFile(new URL(name, dir), "utf8"));
const { bundle } = await read("proof.json");
const trust = await read("trust.json");
const { genesisHash, shredVersion, activationEpoch, activationSlot } = trust;
assert.equal(genesisHash, "9QZouCApYgSPdzGnvutpt43gdQz51Cupvm5UJ3PNu6S9");
const hash = (data) => createHash("sha256").update(data).digest();
let previousBoundaryHash = null;
const epochs = bundle.epochs.map(
  ({ epoch, firstSlot, lastSlot, validators }) => {
    const selectionEpoch = String(BigInt(epoch) - 1n);
    const bankSlot = BigInt(selectionEpoch) * 100n;
    const bankHash = bs58.encode(
      hash("qavvi:consensus-fixture:v1:bank-" + selectionEpoch),
    );
    const entry = {
      epoch,
      firstSlot,
      lastSlot,
      selectionEpoch,
      bankSlot: String(bankSlot),
      parentSlot: String(bankSlot - 1n),
      bankHash,
      previousBoundaryHash,
      admittedCount: validators.length,
      totalStake: String(
        validators.reduce((total, v) => total + BigInt(v.stake), 0n),
      ),
      validators: validators.map(({ voteAccount, stake, publicKey }, i) => ({
        voteAccount,
        effectiveStake: stake,
        registration: {
          address: deriveFinalityRegistration(voteAccount),
          owner: "Vote111111111111111111111111111111111111111",
          dataBase64: Buffer.concat([
            Buffer.from("PQF1"),
            Buffer.from(publicKey, "base64"),
          ]).toString("base64"),
          lastWriteSlot:
            i === 1 && BigInt(epoch) >= 12n ? "1050" : String(820 + i),
        },
      })),
    };
    previousBoundaryHash = bankHash;
    return entry;
  },
);
const bytes = Buffer.from(
  JSON.stringify(
    {
      format: "qavvi.simd-0772.validator-replay.v1",
      revision: bundle.revision,
      genesisHash,
      shredVersion,
      activationEpoch,
      activationSlot,
      registrationActivationSlot: "800",
      admissionActivationSlot: "900",
      epochSchedule: { slotsPerEpoch: "100", warmup: false },
      epochs,
    },
    null,
    2,
  ) + "\n",
);
const replaySha256 = hash(bytes).toString("hex");
const result = bootstrapFinality(bytes, replaySha256, trust);
assert.deepEqual(result.trust, trust);
assert.deepEqual(result.epochs, bundle.epochs);
assert.deepEqual(
  result.audit.boundaries.map((b) => b.rotations),
  [0, 0, 1, 0],
);
await writeFile(new URL("replay.json", dir), bytes);
console.log(JSON.stringify({ source: "synthetic-demo", replaySha256 }));
