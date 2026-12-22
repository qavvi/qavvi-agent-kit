import { expect, test } from "bun:test";
import { address, getAddressEncoder, type Address } from "@solana/kit";
import { command } from "./main";
import {
  authority,
  mintOne,
  otherMember,
  program,
  token,
  tokenAccount,
} from "./instructions";
import { checkBalances, creation, proof } from "./token";
import { verifyStack } from "./export";
import { validateSnapshot } from "./stack";
import { bind, load } from "./receipts";

test("CLI only accepts the pinned devnet program with both explicit transfer flags", () => {
  const args = ["handover", program, "../one_time_vault_portable.so"];
  expect(command(args).send).toBe(false);
  expect(command([...args, "--send", "--confirm-upgrade"]).send).toBe(true);
  expect(() => command([...args, "--send"])).toThrow();
  expect(() => command([...args, "--confirm-upgrade"])).toThrow();
  expect(() =>
    command(["audit", ...args.slice(1), "--send", "--confirm-upgrade"]),
  ).toThrow();
  expect(() =>
    command([
      "handover",
      authority,
      ...args.slice(2),
      "--send",
      "--confirm-upgrade",
    ]),
  ).toThrow();
  expect(() => command(["mint", "--send", "--send"])).toThrow();
  expect(() => command(["create", authority, "--send"])).toThrow();
});

const encode = (address: Address) => getAddressEncoder().encode(address);

test("MintToChecked binds a single indivisible token to the Falcon wallet ATA", async () => {
  const ix = await mintOne(otherMember);
  expect(ix.programAddress).toBe(token);
  expect(ix.accounts!.map((a) => a.address)).toEqual([
    otherMember,
    await tokenAccount(otherMember),
    authority,
  ]);
  expect([...ix.data!]).toEqual([14, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test("readbacks reject an incorrect supply, unexpected authority or delegated account", () => {
  const mint = Buffer.alloc(82);
  mint.writeUInt32LE(1);
  mint.set(encode(authority), 4);
  mint.writeBigUInt64LE(1n, 36);
  mint[45] = 1;
  const ata = Buffer.alloc(165);
  ata.set(encode(otherMember), 0);
  ata.set(encode(authority), 32);
  ata.writeBigUInt64LE(1n, 64);
  ata[108] = 1;
  checkBalances(otherMember, mint, ata, 1n);
  for (const [offset, value] of [
    [0, 0],
    [4, 0],
    [36, 2],
    [44, 1],
    [45, 0],
    [46, 1],
  ] as const) {
    const wrong = Buffer.from(mint);
    wrong[offset] = value;
    expect(() => checkBalances(otherMember, wrong, ata, 1n)).toThrow();
  }
  for (const [offset, value] of [
    [0, 0],
    [32, 0],
    [64, 2],
    [72, 1],
    [108, 2],
    [129, 1],
  ] as const) {
    const wrong = Buffer.from(ata);
    wrong[offset] = value;
    expect(() => checkBalances(otherMember, mint, wrong, 1n)).toThrow();
  }
});

test("the signed creation envelope is bound to the receipt, label and first account signer", async () => {
  const saved = await load("10-create");
  // A minimal RPC-shaped input isolates the real signed envelope. The complete
  // archived bank, inner instructions and balances are tested by export.ts.
  const response = {
    transaction: [saved.wire, "base64"] as const,
    version: 1,
    slot: BigInt(saved.slot),
    blockTime: null,
    meta: {
      err: null,
      fee: BigInt(saved.fee),
      computeUnitsConsumed: BigInt(saved.units),
      preBalances: [],
      postBalances: [],
    },
  };
  const tx = await bind("10-create", saved, response);
  expect(await creation(tx)).toBe(
    address("1V7iu58VGE5umh3dRE5RyccQLsVjhx8XUQxYYjbbJyS"),
  );
  for (const patch of [
    { label: "10-mint" },
    { genesis: "other" },
    { version: 0 },
    { slot: "1" },
    { fee: "0" },
    { units: "0" },
    { bytes: saved.bytes + 1 },
    { wire: saved.wire + "AA" },
    { payer: authority },
    { signature: (await load("10-mint")).signature },
    { lifetime: { ...saved.lifetime, blockhash: otherMember } },
  ])
    await expect(
      bind("10-create", { ...saved, ...patch }, response),
    ).rejects.toThrow();
  await expect(
    bind("10-create", saved, {
      ...response,
      meta: { ...response.meta, err: "failed" },
    }),
  ).rejects.toThrow();
});

// Missing evidence must fail the suite, even when no RPC is available.
const bank = await load("10-snapshot");
if (!bank) throw new Error("Missing Q-Day snapshot");
{
  const mint = address("1V7iu58VGE5umh3dRE5RyccQLsVjhx8XUQxYYjbbJyS");
  const handoverSlot = BigInt((await load("10-handover")).slot);
  test("the complete archived devnet stack verifies without signing or RPC", async () => {
    const checked = await verifyStack("--offline");
    expect(checked.issued.mint).toBe(mint);
    expect(checked.deploy.upgradeAuthority).toBe(authority);
    expect(checked.multisig.threshold).toBe(2);
    expect(checked.issued.signature).toBe(
      "4sk8Fq56142nosR1QuVRCoebrENmv7CCGBY2DEK486T18RKTatJpVLKtL8LfHpPzh4ZYo7sVwxteUjX9LCMs1xZe",
    );
  });

  test("the public bank binds the exact program, mint, Vector accounts, settings and vault", async () => {
    await validateSnapshot(mint, bank, handoverSlot, true);
    for (const [index, offset] of [
      [0, 4],
      [1, 13],
      [1, 45],
      [2, 4],
      [3, 32],
      [4, 64],
      [5, 64],
      [6, 24],
      [6, 56],
    ] as const) {
      const changed = structuredClone(bank);
      const account = changed.value[index];
      const data = Buffer.from(account.data[0], "base64");
      data[offset] = data[offset] === 0 ? 1 : 0;
      account.data[0] = data.toString("base64");
      await expect(
        validateSnapshot(mint, changed, handoverSlot, true),
      ).rejects.toThrow();
    }
    const changed = structuredClone(bank);
    changed.addresses[7] = otherMember;
    await expect(
      validateSnapshot(mint, changed, handoverSlot, true),
    ).rejects.toThrow();
    await expect(
      validateSnapshot(mint, bank, BigInt(bank.slot) + 1n, true),
    ).rejects.toThrow();
  });

  test("the mint proof rejects an unrelated destination or a missing balance increase", async () => {
    const tx = await bind(
      "10-mint",
      await load("10-mint"),
      await load("rpc/10-mint"),
    );
    await proof(tx, mint);
    const changed = structuredClone(tx);
    changed.instructions[2]!.inner[0]!.accounts[1] = otherMember;
    await expect(proof(changed, mint)).rejects.toThrow();
    tx.tokenBalances.post = [];
    await expect(proof(tx, mint)).rejects.toThrow();
  });
}
