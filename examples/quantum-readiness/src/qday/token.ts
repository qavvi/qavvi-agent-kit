import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  generateKeyPairSigner,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import {
  bytesEqual,
  deriveVector,
  fetchVector,
  parseVectorTransaction,
  recomputeAdvanceMessage,
  verifyMessageFalcon512,
  VECTOR_PROGRAM_ID,
  type LandedTx,
  type LandedInstruction,
} from "@quantum-ready/vector-kit";
import { readFile } from "node:fs/promises";
import { rpc, commitment, execute, builderAddress } from "../devnet";
import { authorize, wallet } from "../vector-wallet";
import {
  authority,
  vector,
  associated,
  system,
  token,
  setup,
  mintOne,
  tokenAccount,
} from "./instructions";
import { check, load, record, receipt } from "./receipts";

const decode = getAddressDecoder();
const keyAt = (bytes: Uint8Array, offset: number) =>
  decode.decode(bytes.subarray(offset, offset + 32));
const pub = () =>
  readFile("evidence/falcon-public.bin").then((bytes) =>
    Uint8Array.from(bytes),
  );

export async function checkAuthority() {
  const key = await pub();
  const ref = await deriveVector("falcon512", key);
  check(
    ref.vector === vector && ref.system === authority,
    "Unexpected Challenge 2 public key",
  );
  const state = await fetchVector(rpc, vector, {
    programIds: [VECTOR_PROGRAM_ID],
  });
  check(
    state?.initialized &&
      state.verifier === ref.verifier &&
      bytesEqual(state.identity, ref.identity),
    "Falcon wallet no longer has the pinned verifier and key",
  );
  return [
    {
      vector,
      scheme: "Falcon-512",
      publicKeyBase64: Buffer.from(key).toString("base64"),
      previousNonce: decode.decode(state.nonce),
    },
  ];
}

function accounts(ix: Pick<LandedInstruction, "accounts">, expected: string[]) {
  return (
    ix.accounts.length === expected.length &&
    ix.accounts.every((key, i) => key === expected[i])
  );
}

export async function creation(tx: LandedTx) {
  const [create, init, ata] = tx.instructions;
  check(
    tx.instructions.length === 3 &&
      create &&
      init &&
      ata &&
      tx.signatures.length === 2,
    "Expected a single fresh mint",
  );
  const mint = address(create.accounts[1]!);
  const destination = await tokenAccount(mint);
  const data = Buffer.from(create.data);
  check(
    create.programId === system &&
      accounts(create, [builderAddress, mint]) &&
      tx.accountKeys[1]?.address === mint &&
      tx.accountKeys[1]?.signer &&
      data.length === 52 &&
      data.readUInt32LE(0) === 0 &&
      data.readBigUInt64LE(12) === 82n &&
      keyAt(data, 20) === token,
    "Unexpected mint creation",
  );
  check(
    init.programId === token &&
      accounts(init, [mint]) &&
      init.data.length === 35 &&
      init.data[0] === 20 &&
      init.data[1] === 0 &&
      keyAt(init.data, 2) === authority &&
      init.data[34] === 0,
    "Unexpected mint initialization",
  );
  check(
    ata.programId === associated &&
      accounts(ata, [
        builderAddress,
        destination,
        authority,
        mint,
        system,
        token,
      ]) &&
      ata.data.length === 1 &&
      ata.data[0] === 1,
    "Unexpected ATA creation",
  );
  return mint;
}

export function checkBalances(
  mint: Address,
  mintBytes: Buffer,
  ataBytes: Buffer,
  expected: bigint,
) {
  check(
    mintBytes.length === 82 &&
      mintBytes.readUInt32LE(0) === 1 &&
      keyAt(mintBytes, 4) === authority &&
      mintBytes.readBigUInt64LE(36) === expected &&
      mintBytes[44] === 0 &&
      mintBytes[45] === 1 &&
      mintBytes.readUInt32LE(46) === 0,
    "Unexpected mint authority, supply, decimals or freeze authority",
  );
  check(
    ataBytes.length === 165 &&
      keyAt(ataBytes, 0) === mint &&
      keyAt(ataBytes, 32) === authority &&
      ataBytes.readBigUInt64LE(64) === expected &&
      ataBytes[108] === 1 &&
      ataBytes.readUInt32LE(72) === 0 &&
      ataBytes.readUInt32LE(129) === 0,
    "Unexpected token account",
  );
}

async function balances(mint: Address, supply: bigint) {
  const [m, a] = (
    await rpc
      .getMultipleAccounts([mint, await tokenAccount(mint)], {
        commitment,
        encoding: "base64",
      })
      .send()
  ).value;
  check(
    m?.owner === token && a?.owner === token,
    "Expected both SPL accounts. Wait for RPC readback.",
  );
  checkBalances(
    mint,
    Buffer.from(m.data[0], "base64"),
    Buffer.from(a.data[0], "base64"),
    supply,
  );
}

export async function proof(tx: LandedTx, mint: Address) {
  const prior = await load("10-mint-prior");
  const key = await pub();
  const ref = await deriveVector("falcon512", key);
  check(
    ref.vector === vector &&
      ref.system === authority &&
      prior?.length === 1 &&
      prior[0].vector === vector &&
      prior[0].scheme === "Falcon-512" &&
      prior[0].publicKeyBase64 === Buffer.from(key).toString("base64"),
    "Expected the pinned public key and pre-mint state",
  );
  const { advances, passthroughs } = parseVectorTransaction(tx, [
    VECTOR_PROGRAM_ID,
  ]);
  const [advance] = advances;
  const [pass] = passthroughs;
  check(
    tx.instructions.length === 3 &&
      tx.signatures.length === 1 &&
      advances.length === 1 &&
      passthroughs.length === 1 &&
      advance?.instructionIndex === 1 &&
      pass?.instructionIndex === 2 &&
      advance.signers.length === 1 &&
      advance.signers[0]?.vector === vector &&
      advance.signers[0]?.verifier === ref.verifier &&
      advance.signers[0]?.nonceAccount === null &&
      advance.messageBytes &&
      pass.signers.length === 1 &&
      pass.signers[0]?.vector === vector &&
      pass.signers[0]?.asSystem,
    "Unexpected Vector authorization",
  );
  const nonce = Uint8Array.from(
    getAddressEncoder().encode(address(prior[0].previousNonce)),
  );
  const message = recomputeAdvanceMessage(tx, advance, [nonce]);
  const verify = tx.instructions[0]!.data;
  check(
    message &&
      bytesEqual(message, advance.messageBytes) &&
      verify.length === 667 &&
      verify[0] === 0 &&
      verifyMessageFalcon512(key, message, verify.slice(1)),
    "Failed Falcon proof or prior nonce mismatch",
  );
  const expected = await mintOne(mint);
  const dest = await tokenAccount(mint);
  check(
    pass.wrapped.length === 1 &&
      pass.inner.length === 1 &&
      pass.inner[0]?.stackHeight === 2,
    "Unexpected mint instruction count",
  );
  for (const ix of [pass.wrapped[0]!, pass.inner[0]!])
    check(
      ix.programId === token &&
        accounts(ix, [mint, dest, authority]) &&
        bytesEqual(ix.data, Uint8Array.from(expected.data!)),
      "Unexpected MintToChecked parameters",
    );
  for (const [rows, amount] of [
    [tx.tokenBalances.pre, 0n],
    [tx.tokenBalances.post, 1n],
  ] as const)
    check(
      rows.some(
        (row) =>
          row.account === dest &&
          row.mint === mint &&
          row.owner === authority &&
          row.amount === amount &&
          row.decimals === 0,
      ),
      "Unexpected minted token balance",
    );
  return {
    mint,
    destination: dest,
    authority,
    signature: tx.signature,
    message: advance.message,
  };
}

export async function create(payer: KeyPairSigner) {
  await checkAuthority();
  const prior = await receipt("10-create");
  if (prior) {
    console.log(
      "Existing creation",
      await creation(prior.landed),
      prior.landed.signature,
    );
    return;
  }
  check(
    !(await load("10-mint.signed")) && !(await load("10-mint-prior")),
    "Incomplete local history",
  );
  // The temporary mint account signer is used once in this atomic transaction.
  // The signing key has no authority afterwards. It never goes to disk.
  const fresh = await generateKeyPairSigner();
  const rent = await rpc.getMinimumBalanceForRentExemption(82n).send();
  console.log(
    "Fresh devnet mint",
    fresh.address,
    "controlled by",
    authority,
    "freeze disabled",
  );
  await execute("10-create", payer, await setup(payer, fresh, rent));
  if (process.argv.includes("--send")) {
    const result = await receipt("10-create");
    check(
      result && (await creation(result.landed)) === fresh.address,
      "Creation readback failed",
    );
    await balances(fresh.address, 0n);
    console.log("Verified mint with zero supply", fresh.address);
  }
}

export async function issue(payer: KeyPairSigner) {
  const setupTx = await receipt("10-create");
  check(setupTx, "Run create first");
  const mint = await creation(setupTx.landed);
  const previous = await receipt("10-mint");
  if (previous) {
    await balances(mint, 1n);
    console.log("Already issued", await proof(previous.landed, mint));
    return;
  }
  await balances(mint, 0n);
  const signer = await wallet();
  const state = await checkAuthority();
  const tx = await authorize(payer, signer, [await mintOne(mint)]);
  const latest = await checkAuthority();
  check(
    latest[0]!.previousNonce === state[0]!.previousNonce,
    "Wallet nonce changed before submission",
  );
  console.log("Issue one devnet unit", mint, "to", await tokenAccount(mint));
  if (process.argv.includes("--send")) {
    const old = await load("10-mint-prior");
    if (old)
      check(
        JSON.stringify(old) === JSON.stringify(state),
        "Conflicting prior state",
      );
    else await record("10-mint-prior", state);
  }
  await execute("10-mint", payer, tx.instructions);
  if (process.argv.includes("--send")) {
    const result = await receipt("10-mint");
    check(result, "Missing proof receipt");
    await balances(mint, 1n);
    console.log("Confirmed issuance", await proof(result.landed, mint));
  }
}
