// Read-only. Validate the current program bytes against the reproducible builds.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/kit";
import { builderAddress, devnet, rpc } from "./devnet";

const loader = address("BPFLoaderUpgradeab1e11111111111111111111111");
const encoded = (key: string) =>
  Buffer.from(getAddressEncoder().encode(address(key)));
const builds = [
  [
    "04",
    "4tayqUxa1kfeSfdvAdiDDQmte6bGveQfK31aVUcFzfx7",
    112672,
    "a2cf4b6457d9b65cd230b7fcd5c429dfde1794bf5bc1bfce075b9bff2d8fc30b",
  ],
  [
    "05",
    "BLcqUrTdMnS9kwX4hp64YzpKnWSKJomfQHsPsnBZFNEV",
    277864,
    "f86f4c2a46729220a2c0590f7e0ca33b1eed24645a43a57a3c46f8f5d2b28530",
  ],
  [
    "09",
    "3d5BcY6LaZMAsFvntnmpzhzHFpy24z8R7n7e6phd1Cob",
    22560,
    "8b3fdf9263c78f4a818431acc9ae2a9525d81e0bbf1cff0be30fc16a2699bce1",
  ],
] as const;

assert.equal(await rpc.getGenesisHash().send(), devnet, "Devnet required");
for (const [challenge, program, size, digest] of builds) {
  const [dataAddress] = await getProgramDerivedAddress({
    programAddress: loader,
    seeds: [encoded(program)],
  });
  const {
    value: [account, data],
    context,
  } = await rpc
    .getMultipleAccounts([address(program), dataAddress], {
      commitment: "finalized",
      encoding: "base64",
    })
    .send();
  assert(
    account?.executable && data && !data.executable,
    "Missing executable or ProgramData",
  );
  assert.equal(account.owner, loader);
  assert.equal(data.owner, loader);
  const link = Buffer.from(account.data[0], "base64");
  assert.equal(link.readUInt32LE(), 2);
  assert(link.subarray(4).equals(encoded(dataAddress)));
  const bytes = Buffer.from(data.data[0], "base64");
  assert.equal(bytes.length, 45 + size);
  assert.equal(bytes.readUInt32LE(), 3);
  const receipt = JSON.parse(
    readFileSync(
      new URL("../evidence/" + challenge + "-deploy.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(
    bytes.readBigUInt64LE(4),
    BigInt(receipt.slot),
    "Program deployment slot changed",
  );
  assert.equal(bytes[12], 1);
  assert(
    bytes.subarray(13, 45).equals(encoded(builderAddress)),
    "Upgrade authority changed",
  );
  assert.equal(
    createHash("sha256").update(bytes.subarray(45)).digest("hex"),
    digest,
    "Executable changed",
  );
  console.log(
    challenge,
    program,
    "matched at devnet slot",
    context.slot.toString(),
    digest,
  );
}
