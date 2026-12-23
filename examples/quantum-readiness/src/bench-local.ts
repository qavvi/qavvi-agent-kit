import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  address,
  getAddressDecoder,
  type Address,
  type Instruction,
} from "@solana/kit";
import {
  decodeVectorAccount,
  getPassthroughInstruction,
  signAdvanceInstructions,
  signV1Transaction,
  VECTOR_PROGRAM_ID,
} from "@quantum-ready/vector-kit";
import { builderAddress, client, commitment, rpc } from "./devnet";
import { payment, target, wallet } from "./vector-wallet";

const loader = address("BPFLoaderUpgradeab1e11111111111111111111111");
async function readProgram(id: Address) {
  const read = async (account: Address) => {
    const data = (
      await rpc
        .getAccountInfo(account, { encoding: "base64", commitment })
        .send()
    ).value;
    if (!data || data.owner !== loader)
      throw new Error("Unexpected program loader");
    return Buffer.from(data.data[0], "base64");
  };
  const program = await read(id);
  if (program.length !== 36 || program.readUInt32LE() !== 2)
    throw new Error("Expected program account");
  const data = await read(getAddressDecoder().decode(program.subarray(4)));
  if (data.readUInt32LE() !== 3 || data.readUInt32BE(45) !== 0x7f454c46)
    throw new Error("Invalid program data");
  return {
    id,
    code: Uint8Array.from(data.subarray(45)),
    slot: data.readBigUInt64LE(4),
  };
}

export type Trial = {
  instructions: Instruction[];
  validUntil: bigint;
  units: number;
};
export async function snapshot() {
  await client();
  const { ref } = await wallet();
  const to = target(builderAddress);
  const programs = await Promise.all([
    readProgram(ref.verifier),
    readProgram(ref.programId),
  ]);
  const accounts = [builderAddress, ref.vector, ref.system, to];
  const snap = await rpc
    .getMultipleAccounts(accounts, { commitment, encoding: "base64" })
    .send();
  return { programs, accounts, snap };
}

export async function setup({
  programs,
  accounts,
  snap,
}: Awaited<ReturnType<typeof snapshot>>) {
  const payer = await client();
  const { ref, key } = await wallet();
  const vm = new LiteSVM().withSigverify(true);
  for (const { id, code } of programs)
    vm.addProgramWithLoader(id, code, loader);
  vm.warpToSlot(snap.context.slot);
  for (const [i, a] of snap.value.entries()) {
    if (!a || a.executable) throw new Error("Missing required account");
    vm.setAccount({
      address: accounts[i]!,
      data: Buffer.from(a.data[0], "base64"),
      lamports: a.lamports,
      programAddress: a.owner,
      executable: false,
      space: a.space,
    });
  }
  if (snap.value[1]?.owner !== VECTOR_PROGRAM_ID)
    throw new Error("Wrong Vector owner");
  const account = decodeVectorAccount(
    Buffer.from(snap.value[1].data[0], "base64"),
  );
  if (!account.initialized || account.verifier !== ref.verifier)
    throw new Error("Unexpected Vector state");
  const post = [
    getPassthroughInstruction(
      ref.programId,
      [{ vector: ref.vector, system: ref.system, asSystem: true }],
      [payment(builderAddress, ref)],
    ),
  ];
  // Local transactions use the VM blockhash. Only the selected instructions get a devnet blockhash.
  const lifetime = {
    blockhash: vm.latestBlockhash(),
    lastValidBlockHeight: 150n,
  };
  async function trial(validUntil: bigint): Promise<Trial> {
    const signed = signAdvanceInstructions({
      programId: ref.programId,
      feePayer: builderAddress,
      signers: [{ ref, key, nonce: account.nonce }],
      validUntil,
      post,
    });
    const instructions = [...signed.instructions, ...post];
    const tx = await signV1Transaction({
      feePayer: payer,
      instructions,
      lifetime,
    });
    const result = vm.simulateTransaction(tx);
    if (result instanceof FailedTransactionMetadata)
      throw new Error(result.toString().slice(0, 600));
    return {
      units: Number(result.meta().computeUnitsConsumed()),
      validUntil,
      instructions,
    };
  }
  return { trial, slot: snap.context.slot };
}
