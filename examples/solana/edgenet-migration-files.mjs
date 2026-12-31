// Reproduce the public pilot only. An operator must keep the actual approvals
// independently of RPC reports. This example never reads a user-supplied file.
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bs58 from "bs58";
import pilot from "./edgenet-ml-dsa-transfer.json" with { type: "json" };

const json = (data) => JSON.stringify(data, null, 2) + "\n";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const funding = json(pilot.migration);
const payment = json(pilot.record);
const message = Buffer.from(pilot.migration.transaction[0], "base64").subarray(65);
const wire = Buffer.from(pilot.record.transaction[0], "base64");
const approval = json({
  format: "qavvi.edgenet-migration.v1",
  funding: {
    sha256: digest(funding),
    signature: pilot.migrationId,
    plan: {
      network: "edgenet",
      genesisHash: pilot.genesisHash,
      source: pilot.source,
      destination: pilot.sender,
      // The pilot wire carries the destination key after its v2 message, tag and bump.
      publicKey: wire.subarray(166, 166 + 1312).toString("base64"),
      message: message.toString("base64"),
      recentBlockhash: bs58.encode(message.subarray(100, 132)),
      lamports: "2000000",
      feeLamports: "5000",
      maxFeeLamports: "5000",
      slot: 555480,
    },
  },
  native: {
    sha256: digest(payment),
    transactionId: pilot.transactionId,
    wire: wire.toString("base64"),
    sender: pilot.sender,
    recipient: pilot.recipient,
    lamports: "1000000",
  },
  lastSlot: 555506,
});

const directory = mkdtempSync(join(tmpdir(), "qavvi-edgenet-"));
for (const [name, text] of Object.entries({ approval, funding, payment }))
  writeFileSync(join(directory, name + ".json"), text, { flag: "wx", mode: 0o600 });
console.log(directory);
