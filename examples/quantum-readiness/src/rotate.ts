import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/kit";
import {
  buildVectorInstructions,
  getMigrateInstructions,
  vectorKeyIdentity,
  vectorRefAt,
  fetchVector,
  VECTOR_PROGRAM_ID,
} from "@quantum-ready/vector-kit";
import { client, rpc, execute, commitment, builderAddress } from "./devnet";
import {
  initialMembers,
  checkedVault,
  memberKey,
  exclusive,
  proof,
} from "./vault";
import { proveKeySigns } from "./keys";
import { SYSTEM_PROGRAM } from "./squads";

export async function agilityTarget() {
  const [target] = await getProgramDerivedAddress({
    programAddress: SYSTEM_PROGRAM,
    seeds: [
      new TextEncoder().encode("agility-target"),
      getAddressEncoder().encode(builderAddress),
    ],
  });
  if (target !== address("D2XhgLNPX9MKuiE5dbRqtVLW6G2SMBR7U8CwtmLHRJYk"))
    throw new Error("Target mismatch");
  return target;
}

if (import.meta.main)
  await exclusive(async () => {
    const payer = await client();
    const [first, second] = await initialMembers();
    const { settings, vault } = await checkedVault([first.ref, second.ref]);
    if (
      settings !== address("2M1PKeubP5uYCCQq9cpoFbCz9Thrgda1wJvm6yXPWK5U") ||
      vault !== address("41jogcxqNGBM4i2CTNxds2bBWqFKWVWu5EBwKFaNDtVK") ||
      second.ref.vector !==
        address("D93AWSscpTBQ6tFYLShtHoaDqjp5LZvdL7BgSxoc3rtg") ||
      second.ref.verifier !==
        address("8g1iFffdk1rijdWT6dCTbnAdzB3FSc3bzeLAiUKcTrEp")
    )
      throw new Error("Not the assigned vault or member");
    const action = process.argv[2];
    const key = await memberKey("mldsa44", action === "rotate");
    proveKeySigns(key);
    const ref = await vectorRefAt(
      second.ref.vector,
      key.scheme,
      vectorKeyIdentity(key),
      VECTOR_PROGRAM_ID,
    );
    if (ref.system !== second.ref.system || ref.scheme.name !== "mldsa44")
      throw new Error("Wrong replacement key or member");
    const current = await fetchVector(rpc, ref.vector, {
      programIds: [VECTOR_PROGRAM_ID],
    });
    if (!current?.initialized) throw new Error("Check initialization");
    if (action === "rotate") {
      if (current.verifier !== second.ref.verifier)
        throw new Error("Expected current XMSS member");
      const [migrate, ...later] = getMigrateInstructions(ref, payer);
      if (!migrate || later.length !== 2)
        throw new Error(
          "Expected one migration and two key setup instructions",
        );
      const before = (await rpc.getBalance(vault, { commitment }).send()).value;
      const tx = await buildVectorInstructions({
        rpc,
        feePayer: payer.address,
        signers: [{ ...second, asSystem: false }],
        instructions: [migrate],
        post: later,
        validUntil: (await rpc.getSlot({ commitment }).send()) + 160n,
      });
      await execute("08-rotation", payer, tx.instructions);
      if (process.argv.includes("--send")) {
        const migrated = await fetchVector(rpc, ref.vector, {
          programIds: [VECTOR_PROGRAM_ID],
        });
        if (!migrated?.initialized || migrated.verifier !== ref.verifier)
          throw new Error("Check migrated member before continuing");
        await checkedVault([first.ref, ref]);
        if (
          (await rpc.getBalance(vault, { commitment }).send()).value !== before
        )
          throw new Error("Vault balance changed during rotation");
        console.log("ML-DSA-44 initialized. Unchanged vault balance", before);
      }
    } else if (action === "proof") {
      if (current.verifier !== ref.verifier)
        throw new Error("ML-DSA-44 required");
      await proof(
        "08-proof",
        payer,
        [first, { key, ref }],
        await agilityTarget(),
      );
    } else throw new Error("Specify rotate or proof");
  });
