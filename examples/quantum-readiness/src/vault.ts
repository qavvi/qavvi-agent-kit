import {
  address,
  type Address,
  type KeyPairSigner,
  type Instruction,
} from "@solana/kit";
import {
  buildVectorInstructions,
  fetchVector,
  getInitializeInstructions,
  getSystemTransferInstruction,
  vectorRefFor,
  type VectorKey,
  type VectorRef,
  VECTOR_PROGRAM_ID,
} from "@quantum-ready/vector-kit";
import { mkdir, readFile, writeFile, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ALL_PERMISSIONS,
  programConfigAddress,
  readMembers,
  readProgramConfig,
  smartAccountCreateInstruction,
  smartExecuteSync,
  smartSettingsAddress,
  vaultAddress,
  SQUADS_SMART,
} from "./squads";
import { wallet } from "./vector-wallet";
import { createKey, loadKey, proveKeySigns } from "./keys";
import { client, commitment, execute, rpc } from "./devnet";

export const airlockTarget = address(
  "Am41nwiLeXgqrtcQEBP3APqcrDnJaJiZZWL5igt4UJJg",
);
const keys = join(homedir(), ".config", "quantum-ready", "qavvi-squads-devnet");
const statePath = "evidence/07-settings.json";
type Member = { key: VectorKey; ref: VectorRef };

export async function exclusive(fn: () => Promise<void>) {
  await mkdir(keys, { recursive: true, mode: 0o700 });
  const path = join(keys, "in-progress.lock");
  const lock = await open(path, "wx", 0o600);
  try {
    await fn();
  } finally {
    await lock.close();
    await unlink(path);
  }
}
export async function memberKey(scheme: "xmss" | "mldsa44", create = false) {
  let key = loadKey(keys, scheme);
  if (!key && create) key = await createKey(keys, scheme);
  if (!key || key.scheme !== scheme)
    throw new Error("Missing " + scheme + " devnet key");
  return key;
}
export async function initialMembers(
  create = false,
): Promise<[Member, Member]> {
  const first = await wallet();
  const key = await memberKey("xmss", create);
  const ref = await vectorRefFor(key);
  return [first, { key, ref }];
}
async function create(payer: KeyPairSigner, members: Member[]) {
  for (const { ref } of members) {
    const acc = await fetchVector(rpc, ref.vector, {
      programIds: [VECTOR_PROGRAM_ID],
    });
    if (!acc?.initialized || acc.verifier !== ref.verifier)
      throw new Error("Unexpected member account");
  }
  const config = await readProgramConfig(rpc, "smart");
  if (config.fee !== 0n) throw new Error("Squads devnet creation fee changed");
  const settings = await smartSettingsAddress(config.smartAccountIndex + 1n);
  const vault = await vaultAddress("smart", settings, 0);
  const addresses = members.map((m) => m.ref.system);
  const init = smartAccountCreateInstruction({
    programConfig: await programConfigAddress("smart"),
    treasury: config.treasury,
    settings,
    creator: payer,
    threshold: 2,
    members: addresses.map((key) => ({ key, permissions: ALL_PERMISSIONS })),
  });
  const instructions = [
    init,
    getSystemTransferInstruction(payer, vault, 4_000_000n),
  ];
  console.log("Settings", settings, "vault", vault);
  if (process.argv.includes("--send"))
    await writeFile(
      statePath,
      JSON.stringify({ settings, vault, members: addresses }, null, 2) + "\n",
      { flag: "wx" },
    );
  await execute("07-create", payer, instructions);
}
export async function checkedVault(refs: VectorRef[]) {
  const saved = JSON.parse(await readFile(statePath, "utf8"));
  const settings = address(saved.settings);
  const vault = await vaultAddress("smart", settings, 0);
  const account = (
    await rpc
      .getAccountInfo(settings, { commitment, encoding: "base64" })
      .send()
  ).value;
  if (!account || account.owner !== SQUADS_SMART || vault !== saved.vault)
    throw new Error("Invalid Squads deployment");
  const current = await readMembers(rpc, "smart", settings);
  if (
    current.threshold !== 2 ||
    current.members.length !== 2 ||
    refs.length !== 2 ||
    refs[0]!.system === refs[1]!.system ||
    refs.some(
      (ref) =>
        !current.members.some(
          (m) => m.key === ref.system && m.permissions === ALL_PERMISSIONS,
        ),
    )
  )
    throw new Error("Vault membership mismatch");
  return { settings, vault };
}
export async function proof(
  label: "07-airlock" | "08-proof",
  payer: KeyPairSigner,
  members: Member[],
  destination: Address,
) {
  const { settings, vault } = await checkedVault(members.map((m) => m.ref));
  const before = (await rpc.getBalance(destination, { commitment }).send())
    .value;
  if (before !== 0n) throw new Error("Inspect previous proof first");
  const transfer = getSystemTransferInstruction(vault, destination, 1_000_000n);
  const ix: Instruction = await smartExecuteSync({
    settings,
    signers: members.map((m) => m.ref.system),
    instructions: [transfer],
  });
  const signed = await buildVectorInstructions({
    rpc,
    feePayer: payer.address,
    signers: members,
    asSystem: true,
    validUntil: (await rpc.getSlot({ commitment }).send()) + 160n,
    instructions: [ix],
  });
  await execute(label, payer, signed.instructions);
  if (process.argv.includes("--send")) {
    const received =
      (await rpc.getBalance(destination, { commitment }).send()).value - before;
    if (received !== 1_000_000n)
      throw new Error("Check receipt for incorrect amount");
    console.log("Verified vault payment", vault, destination, received);
  }
}
if (import.meta.main)
  await exclusive(async () => {
    const payer = await client();
    const action = process.argv[2];
    const members = await initialMembers(action === "member");
    const xmss = members[1];
    if (action === "member") {
      if (
        await fetchVector(rpc, xmss.ref.vector, {
          programIds: [VECTOR_PROGRAM_ID],
        })
      )
        throw new Error("Already initialized");
      proveKeySigns(xmss.key);
      await execute(
        "07-member",
        payer,
        getInitializeInstructions(xmss.ref, payer),
      );
    } else if (action === "create") {
      await create(payer, members);
    } else if (action === "proof") {
      await proof("07-airlock", payer, members, airlockTarget);
    } else throw new Error("Specify member, create or proof");
  });
