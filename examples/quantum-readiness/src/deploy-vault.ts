// Devnet only. Each signed transaction is journaled before broadcast by execute().
// No general loader access. Only this reproducible challenge build and its dedicated accounts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AccountRole,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import {
  builderAddress,
  client,
  commitment,
  devnet,
  execute,
  rpc,
} from "./devnet";
import { loadKeypair } from "./env";

export const program = address("4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi");
export const buffer = address("6aKHcxnN4vzNYD4S9BJWTnamPeyrwxHpXxuchGZqhAch");
export const loader = address("BPFLoaderUpgradeab1e11111111111111111111111");
const system = address("11111111111111111111111111111111");
const rent = address("SysvarRent111111111111111111111111111111111");
const clock = address("SysvarC1ock11111111111111111111111111111111");
export const hash =
  "14e631050a7d20fee482ddac89ca8d7f10ef2b171b2c831ff3e138a82bd35f55";
const key = (a: Address) => Buffer.from(getAddressEncoder().encode(a));
export const [programData] = await getProgramDerivedAddress({
  programAddress: loader,
  seeds: [key(program)],
});
const rw = (address: Address) => ({
  address,
  role: AccountRole.WRITABLE as const,
});
const ro = (address: Address) => ({
  address,
  role: AccountRole.READONLY as const,
});
const signed = (signer: KeyPairSigner) => ({
  address: signer.address,
  role: AccountRole.WRITABLE_SIGNER as const,
  signer,
});
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};
function create(
  payer: KeyPairSigner,
  signer: KeyPairSigner,
  fee: bigint,
  size: number,
): Instruction {
  return {
    programAddress: system,
    accounts: [signed(payer), signed(signer)],
    data: Buffer.concat([u32(0), u64(fee), u64(BigInt(size)), key(loader)]),
  };
}
export function requireBuild(binary: Buffer) {
  assert.equal(
    createHash("sha256").update(binary).digest("hex"),
    hash,
    "Rebuild using vault-program/README.md",
  );
  assert.equal(binary.readUInt32LE(48), 3);
}
export function validateBuffer(data: Buffer, binary: Buffer) {
  assert.equal(data.length, 37 + binary.length);
  assert.equal(data.readUInt32LE(), 1);
  assert.equal(data[4], 1);
  assert(
    data.subarray(5, 37).equals(key(builderAddress)),
    "Buffer authority changed",
  );
}
export function validateDeployment(
  data: Buffer,
  binary: Buffer,
  authority: Address,
) {
  requireBuild(binary);
  assert.equal(data.readUInt32LE(), 3);
  assert.equal(data[12], 1);
  assert(
    data.subarray(13, 45).equals(key(authority)),
    "Unexpected upgrade authority",
  );
  assert(
    data.subarray(45).equals(binary),
    "Deployed bytes do not match this build",
  );
}
async function account(address: Address, executable = false) {
  const { value } = await rpc
    .getAccountInfo(address, { encoding: "base64", commitment })
    .send();
  if (!value) return null;
  assert.equal(value.owner, loader);
  assert.equal(value.executable, executable);
  return Buffer.from(value.data[0], "base64");
}
async function journaled(label: string) {
  if (!existsSync("evidence/" + label + ".signed.json")) return;
  throw Error(
    "Stopped at " +
      label +
      ". Verify the saved public signature before any retry.",
  );
}
async function main() {
  const [file, mode, ...extra] = process.argv.slice(2);
  assert(
    file && (!mode || mode === "--send") && !extra.length,
    "Usage: bun src/deploy-vault.ts PATH_TO_SO [--send]",
  );
  const binary = readFileSync(file);
  requireBuild(binary);
  assert.equal(await rpc.getGenesisHash().send(), devnet);
  const balance = (await rpc.getBalance(builderAddress, { commitment }).send())
    .value;
  const minimum = async (size: number) =>
    await rpc.getMinimumBalanceForRentExemption(BigInt(size)).send();
  const cost = {
    program: await minimum(36),
    buffer: await minimum(binary.length + 37),
    programData: await minimum(binary.length + 45),
  };
  const existing = await account(program, true);
  const bytes = await account(programData);
  if (existing || bytes) {
    assert(
      existing &&
        bytes &&
        existing.readUInt32LE() === 2 &&
        existing.subarray(4).equals(key(programData)),
    );
    const expectedAuthority = existsSync("evidence/10-handover.json")
      ? address("EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2")
      : builderAddress;
    validateDeployment(bytes, binary, expectedAuthority);
    console.log(
      "Program and upgrade authority verified",
      program,
      programData,
      hash,
    );
    return;
  }
  let stored = await account(buffer);
  if (stored) validateBuffer(stored, binary);
  // The v3 loader refunds the buffer to the payer before charging for ProgramData.
  // https://github.com/anza-xyz/agave/blob/master/programs/bpf_loader/src/lib.rs
  // Leave 2M lamports for deployment fees, the test payout, vault rent and handover.
  const need =
    cost.program + cost.programData - (stored ? cost.buffer : 0n) + 2_000_000n;
  console.log({
    program,
    programData,
    buffer,
    hash,
    balance,
    cost,
    requiredBalance: need,
  });
  if (!mode) return;
  assert(balance >= need, "Insufficient test SOL. No deployment submitted.");
  const payer = await client();
  const load = async (kind: "program" | "buffer", id: Address) => {
    const signer = await loadKeypair(
      join(
        homedir(),
        ".config",
        "quantum-ready",
        "qavvi-vault-" + kind + "-devnet.json",
      ),
    );
    assert.equal(signer.address, id);
    return signer;
  };
  const programSigner = await load("program", program);
  if (!stored) {
    const bufferSigner = await load("buffer", buffer);
    await journaled("03-buffer");
    await execute("03-buffer", payer, [
      create(payer, bufferSigner, cost.buffer, binary.length + 37),
      {
        programAddress: loader,
        accounts: [rw(buffer), ro(builderAddress)],
        data: u32(0),
      },
    ]);
    stored = await account(buffer);
    assert(stored);
    validateBuffer(stored, binary);
  }
  // Each loader instruction still has a 1,232-byte deserialization limit.
  // Batch three small writes within a single 4,096-byte v1 transaction.
  const writeSize = 1024;
  const chunkSize = 3 * writeSize;
  for (let offset = 0; offset < binary.length; offset += chunkSize) {
    const part = binary.subarray(offset, offset + chunkSize);
    const current = stored.subarray(37 + offset, 37 + offset + part.length);
    if (current.equals(part)) continue;
    assert(
      current.every((x) => x === 0),
      "Unexpected pre-existing bytes in the deployment buffer",
    );
    const label = "03-write-" + offset;
    await journaled(label);
    const writes: Instruction[] = [];
    for (let i = 0; i < part.length; i += writeSize) {
      const data = part.subarray(i, i + writeSize);
      writes.push({
        programAddress: loader,
        accounts: [rw(buffer), signed(payer)],
        data: Buffer.concat([
          u32(1),
          u32(offset + i),
          u64(BigInt(data.length)),
          data,
        ]),
      });
    }
    await execute(label, payer, writes);
    stored = await account(buffer);
    assert(stored);
    validateBuffer(stored, binary);
    assert(
      stored.subarray(37 + offset, 37 + offset + part.length).equals(part),
    );
  }
  assert(stored.subarray(37).equals(binary));
  await journaled("03-deploy");
  await execute("03-deploy", payer, [
    create(payer, programSigner, cost.program, 36),
    {
      programAddress: loader,
      accounts: [
        signed(payer),
        rw(programData),
        rw(program),
        rw(buffer),
        ro(rent),
        ro(clock),
        ro(system),
        signed(payer),
      ],
      data: Buffer.concat([u32(2), u64(BigInt(binary.length))]),
    },
  ]);
  const info = await account(program, true),
    data = await account(programData);
  assert(
    info &&
      data &&
      info.readUInt32LE() === 2 &&
      info.subarray(4).equals(key(programData)),
  );
  validateDeployment(data, binary, builderAddress);
  console.log("Verified on devnet", program, hash);
}
if (import.meta.main) await main();
