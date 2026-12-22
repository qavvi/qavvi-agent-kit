// Solana Quantum Readiness Challenge 3. This client is scoped to Qavvi's devnet exercise.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  AccountRole,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
} from "@solana/kit";
import { Signature, VerifyingKey } from "@blueshift-gg/solana-winternitz";
import { builderAddress } from "../devnet";

export const label = "03-vault";
export const amount = 750_000n;
export const recipient = address(
  "EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2",
);
export const system = address("11111111111111111111111111111111");
export const config = {
  computeUnitLimit: 200_000,
  loadedAccountsDataSizeLimit: 1_048_576,
};

const encode = (a: Address) => Uint8Array.from(getAddressEncoder().encode(a));
function sha256(...parts: (string | Uint8Array)[]) {
  const h = createHash("sha256");
  for (const part of parts) h.update(part);
  return h.digest();
}
const tag = (name: string) => sha256("global:" + name).subarray(0, 8);
const u64 = (n: bigint) => {
  const data = Buffer.alloc(8);
  data.writeBigUInt64LE(n);
  return data;
};
const read = (address: Address) => ({ address, role: AccountRole.READONLY });
const write = (address: Address) => ({ address, role: AccountRole.WRITABLE });
const payer = {
  address: builderAddress,
  role: AccountRole.WRITABLE_SIGNER,
} as const;

export function prove(programAddress: Address, nonce: Uint8Array) {
  assert.equal(nonce.length, 32);
  return {
    instruction: {
      programAddress,
      accounts: [],
      data: Buffer.concat([tag("prove"), nonce]),
    },
    expected: sha256(nonce, encode(builderAddress)).toString("base64"),
  };
}

export async function prepare(programAddress: Address, key: Uint8Array) {
  assert.equal(key.length, VerifyingKey.BYTE_LEN);
  const [vault, bump] = await getProgramDerivedAddress({
    programAddress,
    seeds: ["vault", sha256(key)],
  });
  assert.equal(
    new Set([builderAddress, recipient, system, programAddress, vault]).size,
    5,
  );
  const digest = sha256(
    "quantum-ready:vault:",
    encode(vault),
    encode(recipient),
  );
  const open: Instruction = {
    programAddress,
    accounts: [payer, write(vault), read(system)],
    data: Buffer.concat([tag("open"), key, u64(amount)]),
  };
  const topUp: Instruction = {
    programAddress: system,
    accounts: [payer, write(vault)],
    data: Buffer.concat([Uint8Array.of(2, 0, 0, 0), u64(amount)]),
  };
  function spend(signature: Uint8Array): Instruction {
    VerifyingKey.fromBytes(key).verify(digest, Signature.fromBytes(signature));
    return {
      programAddress,
      accounts: [write(vault), write(recipient)],
      data: Buffer.concat([tag("spend"), signature]),
    };
  }
  // The program leaves a spent tombstone at the same PDA. Its contents are public.
  const tombstone = Buffer.concat([Uint8Array.of(2, bump), u64(amount), key]);
  return { vault, digest, open, topUp, spend, tombstone };
}

export const program = address("4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi");
