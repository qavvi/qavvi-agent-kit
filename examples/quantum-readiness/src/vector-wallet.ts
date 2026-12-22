import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { createHash } from "node:crypto";
import {
  VECTOR_PROGRAM_ID,
  getInitializeInstructions,
  getSystemTransferInstruction,
  buildVectorInstructions,
  fetchVector,
  type VectorRef,
} from "@quantum-ready/vector-kit";
import { FALCON_KEYPAIR } from "./env";
import { loadFalconKey, falconRef, type FalconKey } from "./falcon";
import { client, commitment, execute, rpc } from "./devnet";

export function target(builder: Address) {
  const hash = createHash("sha256")
    .update("advent-of-quantum:first-vector:target:v1:")
    .update(Uint8Array.from(getAddressEncoder().encode(builder)))
    .digest();
  return getAddressDecoder().decode(hash);
}
export async function wallet() {
  const key = await loadFalconKey(FALCON_KEYPAIR);
  if (!key) throw new Error("Missing devnet Falcon key");
  const ref = await falconRef(key, VECTOR_PROGRAM_ID);
  if (
    ref.verifier !== address("BaBGKiGZxNxfSfeRTFHyYWh15m11bqEj4Dj6eRhhFqfU") ||
    ref.system !== address("EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2") ||
    ref.programId !== address("DbtwJUKgyCDmYds6k1137Pq28hX9g12LtfCWLkDHAzib")
  )
    throw new Error("Unexpected wallet or program");
  return { key, ref };
}
export function initialize(payer: KeyPairSigner, ref: VectorRef) {
  return [
    ...getInitializeInstructions(ref, payer),
    getSystemTransferInstruction(payer, ref.system, 20_000_000n),
  ];
}
export function payment(payer: Address, ref: VectorRef) {
  return getSystemTransferInstruction(ref.system, target(payer), 1_000_000n);
}
export async function authorize(
  payer: KeyPairSigner,
  signer: { key: FalconKey; ref: VectorRef },
  instructions: Instruction[],
  pre: Instruction[] = [],
) {
  return buildVectorInstructions({
    rpc,
    feePayer: payer.address,
    programId: VECTOR_PROGRAM_ID,
    signers: [signer],
    asSystem: true,
    instructions,
    pre,
    validUntil: (await rpc.getSlot({ commitment }).send()) + 160n,
  });
}
if (import.meta.main) {
  const payer = await client();
  const { key, ref } = await wallet();
  const existing = await fetchVector(rpc, ref.vector, {
    programIds: [VECTOR_PROGRAM_ID],
  });
  if (process.argv[2] === "init") {
    if (existing) throw new Error("Already initialized");
    await execute("02-wallet", payer, initialize(payer, ref));
  } else if (process.argv[2] === "transfer") {
    if (!existing?.initialized || existing.verifier !== ref.verifier)
      throw new Error("Initialize Falcon first");
    const destination = target(payer.address);
    console.log("Challenge 2 target", destination);
    const before = (await rpc.getBalance(destination, { commitment }).send())
      .value;
    if (before !== 0n)
      throw new Error(
        "Challenge target is already funded, check prior receipt",
      );
    const tx = await authorize(payer, { key, ref }, [
      payment(payer.address, ref),
    ]);
    await execute("02-transfer", payer, tx.instructions);
    if (process.argv.includes("--send")) {
      const received =
        (await rpc.getBalance(destination, { commitment }).send()).value -
        before;
      console.log("Target increase", received);
      if (received !== 1_000_000n)
        throw new Error(
          "Target balance mismatch, check receipt before proceeding",
        );
    }
  } else throw new Error("Specify init or transfer");
}
