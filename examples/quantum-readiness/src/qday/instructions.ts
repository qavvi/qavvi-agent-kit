// Narrow, devnet-only profile based on the Solana Foundation's Challenge 10 starter.
import {
  AccountRole,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";

export const program = address("4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi");
export const authority = address(
  "EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2",
);
export const vector = address("deQzZ6FSwsFmDokmihWMRmxNemPnfpDKoQKuBjujLa5");
export const otherVector = address(
  "D93AWSscpTBQ6tFYLShtHoaDqjp5LZvdL7BgSxoc3rtg",
);
export const otherMember = address(
  "8L5GEkPdS7Ls6WPR3a5fRDu6ccqzPfKKVk9U83MyDyoc",
);
export const settings = address("2M1PKeubP5uYCCQq9cpoFbCz9Thrgda1wJvm6yXPWK5U");
export const vault = address("41jogcxqNGBM4i2CTNxds2bBWqFKWVWu5EBwKFaNDtVK");
export const loader = address("BPFLoaderUpgradeab1e11111111111111111111111");
export const token = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const system = address("11111111111111111111111111111111");
export const associated = address(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
const bytes = (key: Address) => getAddressEncoder().encode(key);
const read = (address: Address) => ({ address, role: AccountRole.READONLY });
const write = (address: Address) => ({ address, role: AccountRole.WRITABLE });
const sign = (signer: KeyPairSigner) => ({
  address: signer.address,
  role: AccountRole.WRITABLE_SIGNER,
  signer,
});

export async function tokenAccount(mint: Address) {
  return (
    await getProgramDerivedAddress({
      programAddress: associated,
      seeds: [bytes(authority), bytes(token), bytes(mint)],
    })
  )[0];
}

export async function programDataAddress() {
  return (
    await getProgramDerivedAddress({
      programAddress: loader,
      seeds: [bytes(program)],
    })
  )[0];
}

// Create, initialize and create the ATA in one atomic transaction. No interim mint authority.
export async function setup(
  payer: KeyPairSigner,
  fresh: KeyPairSigner,
  rent: bigint,
): Promise<Instruction[]> {
  if (rent <= 0n || rent > 2_000_000n)
    throw Error("Check current devnet mint rent");
  const mint = fresh.address;
  const create = Buffer.alloc(52);
  create.writeBigUInt64LE(rent, 4);
  create.writeBigUInt64LE(82n, 12);
  create.set(bytes(token), 20);
  // InitializeMint2, zero decimals, no freeze authority.
  const init = Uint8Array.of(20, 0, ...bytes(authority), 0);
  return [
    {
      programAddress: system,
      accounts: [sign(payer), sign(fresh)],
      data: Uint8Array.from(create),
    },
    { programAddress: token, accounts: [write(mint)], data: init },
    {
      programAddress: associated,
      accounts: [
        sign(payer),
        write(await tokenAccount(mint)),
        read(authority),
        read(mint),
        read(system),
        read(token),
      ],
      data: Uint8Array.of(1),
    },
  ];
}

export async function mintOne(mint: Address): Promise<Instruction> {
  return {
    programAddress: token,
    accounts: [
      write(mint),
      write(await tokenAccount(mint)),
      { address: authority, role: AccountRole.READONLY_SIGNER },
    ],
    data: Uint8Array.of(14, 1, 0, 0, 0, 0, 0, 0, 0, 0),
  };
}

export async function handover(payer: KeyPairSigner): Promise<Instruction> {
  return {
    programAddress: loader,
    accounts: [write(await programDataAddress()), sign(payer), read(authority)],
    data: Uint8Array.of(4, 0, 0, 0),
  };
}
