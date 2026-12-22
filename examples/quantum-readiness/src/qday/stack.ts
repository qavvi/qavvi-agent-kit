import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  getAddressDecoder,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import {
  bytesEqual,
  decodeVectorAccount,
  deriveVector,
  findSystemPda,
  FALCON512_VERIFIER,
  MLDSA44_VERIFIER,
  VECTOR_PROGRAM_ID,
  type LandedTx,
} from "@quantum-ready/vector-kit";
import { builderAddress, devnet, execute, rpc } from "../devnet";
import {
  ALL_PERMISSIONS,
  SQUADS_SMART,
  smartSettingsAddress,
  vaultAddress,
} from "../squads";
import {
  authority,
  handover,
  loader,
  otherMember,
  otherVector,
  program,
  programDataAddress,
  settings,
  system,
  token,
  tokenAccount,
  vault,
  vector,
} from "./instructions";
import { check, json, receipt } from "./receipts";
import { checkBalances, creation, proof } from "./token";

const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");
const decode = getAddressDecoder();
const keyAt = (buf: Buffer, offset: number) =>
  decode.decode(buf.subarray(offset, offset + 32));
// The exact Challenge 3 build and the public key enrolled by Qavvi's Challenge 8 migration.
const expectedBinary =
  "14e631050a7d20fee482ddac89ca8d7f10ef2b171b2c831ff3e138a82bd35f55";
const secondKey =
  "123844c6917975f353e2704c99a73694e8d19b6935d2ad60ceaad3dff5e0de82";

export async function checkMultisig(
  buf: Buffer,
  falconData: Buffer,
  mldsaData: Buffer,
) {
  check(
    buf.subarray(0, 8).toString("hex") ===
      sha256("account:Settings").slice(0, 16),
    "Unexpected Smart Account discriminator",
  );
  const seed = buf.readBigUInt64LE(8) + (buf.readBigUInt64LE(16) << 64n);
  check(
    (await smartSettingsAddress(seed)) === settings &&
      (await vaultAddress("smart", settings, 0)) === vault,
    "Wrong settings or vault PDA",
  );
  const threshold = buf.readUInt16LE(56);
  check(
    threshold === 2 && keyAt(buf, 24) === system,
    "Unexpected threshold or settings authority",
  );
  // Smart settings has a variable-length Option<Pubkey> before the signers.
  check(buf[78] === 0 || buf[78] === 1, "Malformed archival authority");
  const countOffset = 78 + (buf[78] === 1 ? 33 : 1) + 8 + 1;
  check(
    buf.readUInt32LE(countOffset) === 2,
    "Unexpected multisig member count",
  );
  const members = [countOffset + 4, countOffset + 4 + 33].map((offset) => {
    check(
      buf[offset + 32] === ALL_PERMISSIONS,
      "Unexpected signer permissions",
    );
    return keyAt(buf, offset);
  });
  check(
    members.includes(authority) && members.includes(otherMember),
    "Wrong multisig wallets",
  );
  const falcon = decodeVectorAccount(Uint8Array.from(falconData));
  const mldsa = decodeVectorAccount(Uint8Array.from(mldsaData));
  const ref = await deriveVector(
    "falcon512",
    Uint8Array.from(await readFile("evidence/falcon-public.bin")),
  );
  check(
    ref.vector === vector &&
      ref.system === authority &&
      falcon.initialized &&
      falcon.verifier === FALCON512_VERIFIER &&
      falcon.keyLen === 1024 &&
      bytesEqual(falcon.identity, ref.identity),
    "Unexpected Falcon signer",
  );
  check(
    mldsa.initialized &&
      mldsa.verifier === MLDSA44_VERIFIER &&
      mldsa.keyLen === 1312 &&
      mldsa.identity.length === 21856 &&
      mldsa.currentKey?.length === 1312 &&
      sha256(mldsa.currentKey) === secondKey,
    "Unexpected ML-DSA signer",
  );
  const wallets = [];
  for (const [id, member, state] of [
    [vector, authority, falcon],
    [otherVector, otherMember, mldsa],
  ] as const) {
    const [pda, bump] = await findSystemPda(VECTOR_PROGRAM_ID, id);
    check(
      pda === member && state.systemBump === bump,
      "Mismatched Vector system PDA",
    );
    wallets.push({
      address: member,
      vector: id,
      verifier: state.verifier,
      scheme: state.scheme,
      identitySha256: sha256(state.identity),
    });
  }
  return { settings, vault, threshold, settingsAuthority: null, wallets };
}

export async function checkProgram(
  binary: Buffer,
  programBytes: Buffer,
  data: Buffer,
) {
  const programData = await programDataAddress();
  check(
    programBytes.length === 36 &&
      programBytes.readUInt32LE(0) === 2 &&
      keyAt(programBytes, 4) === programData,
    "Program does not point to the expected ProgramData",
  );
  check(
    sha256(binary) === expectedBinary && binary.readUInt32BE(0) === 0x7f454c46,
    "Unexpected vault binary",
  );
  check(
    data.length >= 45 + binary.length &&
      data.readUInt32LE(0) === 3 &&
      data[12] === 1 &&
      data.subarray(45, 45 + binary.length).equals(binary) &&
      data.subarray(45 + binary.length).every((b) => b === 0),
    "ProgramData has an unexpected format or different deployed code",
  );
  const upgradeAuthority = keyAt(data, 13);
  check(
    upgradeAuthority === builderAddress || upgradeAuthority === authority,
    "Unexpected upgrade authority",
  );
  return {
    program,
    programData,
    upgradeAuthority,
    deployedSlot: data.readBigUInt64LE(4),
    binarySha256: expectedBinary,
  };
}

export async function verifyHandover(tx: LandedTx) {
  const ix = tx.instructions[0];
  check(
    tx.signatures.length === 1 &&
      tx.instructions.length === 1 &&
      ix?.programId === loader &&
      Buffer.from(ix.data).equals(Buffer.from([4, 0, 0, 0])) &&
      ix.accounts.length === 3 &&
      ix.accounts[0] === (await programDataAddress()) &&
      ix.accounts[1] === builderAddress &&
      ix.accounts[2] === authority,
    "Unexpected loader authority change",
  );
}

const accountsFor = async (mint: Address) => [
  program,
  await programDataAddress(),
  mint,
  await tokenAccount(mint),
  vector,
  otherVector,
  settings,
  vault,
];

export async function capture(
  mint: Address,
  minContextSlot: bigint,
  finalized: boolean,
) {
  const addresses = await accountsFor(mint);
  const commitment = finalized ? "finalized" : "confirmed";
  const result = await rpc
    .getMultipleAccounts(addresses, {
      encoding: "base64",
      commitment,
      minContextSlot,
    })
    .send();
  return {
    genesis: devnet,
    commitment,
    addresses,
    slot: String(result.context.slot),
    value: result.value,
  };
}

export async function validateSnapshot(
  mint: Address,
  result: Awaited<ReturnType<typeof capture>>,
  minContextSlot: bigint,
  finalized: boolean,
  binary?: Buffer,
) {
  const addresses = await accountsFor(mint);
  check(
    result?.genesis === devnet &&
      result.commitment === (finalized ? "finalized" : "confirmed") &&
      typeof result.slot === "string" &&
      /^[1-9][0-9]*$/.test(result.slot) &&
      BigInt(result.slot) >= minContextSlot &&
      result.addresses.length === addresses.length &&
      result.value.length === addresses.length &&
      addresses.every((a, i) => a === result.addresses[i]),
    "Unexpected account list, bank or network",
  );
  function account(index: number, owner: Address, executable = false) {
    const row = result.value[index];
    check(
      row &&
        row.owner === owner &&
        row.executable === executable &&
        row.data[1] === "base64",
      "Missing or incorrect account " + addresses[index],
    );
    const bytes = Buffer.from(row.data[0], "base64");
    check(
      bytes.toString("base64") === row.data[0] &&
        BigInt(row.space) === BigInt(bytes.length),
      "Malformed account encoding",
    );
    return bytes;
  }
  const data = account(1, loader);
  // Offline verification needs only ProgramData. Its first 10976 ELF bytes must match
  // the same pinned digest as the local file required for a live authority change.
  const deploy = await checkProgram(
    binary ?? data.subarray(45, 45 + 10976),
    account(0, loader, true),
    data,
  );
  check(
    deploy.deployedSlot > 0n && deploy.deployedSlot <= BigInt(result.slot),
    "Invalid deployment slot",
  );
  checkBalances(mint, account(2, token), account(3, token), 1n);
  const multisig = await checkMultisig(
    account(6, SQUADS_SMART),
    account(4, VECTOR_PROGRAM_ID),
    account(5, VECTOR_PROGRAM_ID),
  );
  check(account(7, system).length === 0, "Unexpected vault data");
  return {
    slot: result.slot,
    deploy,
    multisig,
    supply: 1,
    decimals: 0,
    freezeAuthority: null,
  };
}

async function snapshot(
  mint: Address,
  binary: Buffer,
  minContextSlot: bigint,
  finalized: boolean,
) {
  return validateSnapshot(
    mint,
    await capture(mint, minContextSlot, finalized),
    minContextSlot,
    finalized,
    binary,
  );
}

// No payer means a public, finalized readback. A dry run only simulates.
// No send can target anything except the pinned program, builder, binary and wallet.
export async function checkStack(binaryPath: string, payer?: KeyPairSigner) {
  const finalized = !payer;
  const send = process.argv.includes("--send");
  check(
    !send ||
      (payer?.address === builderAddress &&
        process.argv.includes("--confirm-upgrade")),
    "Confirm the pinned authority change explicitly",
  );
  const binary = await readFile(binaryPath);
  check(
    sha256(binary) === expectedBinary,
    "Binary differs from the pinned devnet build",
  );
  const init = await receipt("10-create", finalized);
  const minted = await receipt("10-mint", finalized);
  check(init && minted, "Complete create and mint first");
  const mint = await creation(init.landed);
  const issued = await proof(minted.landed, mint);
  let prior = await receipt("10-handover", finalized);
  let current = await snapshot(
    mint,
    binary,
    BigInt((prior ?? minted).landed.slot),
    finalized,
  );
  if (payer && !prior) {
    check(
      current.deploy.upgradeAuthority === builderAddress,
      "Missing prior receipt for the current authority",
    );
    console.log(
      "Devnet transfer of upgrade authority",
      current.deploy,
      "to",
      authority,
    );
    await execute("10-handover", payer, [await handover(payer)]);
    if (!send) return;
    prior = await receipt("10-handover");
    check(prior, "Missing upgrade authority receipt");
    current = await snapshot(mint, binary, BigInt(prior.landed.slot), false);
  }
  check(
    prior && current.deploy.upgradeAuthority === authority,
    "Expected a completed handover",
  );
  await verifyHandover(prior.landed);
  console.log(
    json({
      genesis: devnet,
      commitment: finalized ? "finalized" : "confirmed",
      feePayer: builderAddress,
      create: init.landed.signature,
      issued,
      handover: prior.landed.signature,
      ...current,
    }),
  );
}
