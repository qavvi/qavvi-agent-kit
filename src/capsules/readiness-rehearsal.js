// Opt-in write path, isolated from the read-only SDK. Only a bounded amount
// is carried over. Neither an address nor an instruction is accepted.
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { deriveMlDsa44Address } from "./typed-signers.js";
import {
  edgenetGenesis,
  edgenetFee,
  assembleEdgenetTransfer,
  buildEdgenetTransfer,
  inspectEdgenetTransfer,
} from "./edgenet.js";
import { inspectEdgenetSettlement } from "./edgenet-settlement.js";
import { checkEdgenetCompute } from "./readiness-inspect.js";
import { edgenetReadRpc } from "./devnet-rpc.js";
import { decodeRpcJson } from "./readiness-archive.js";

const finalized = { commitment: "finalized" };
const encode = (v) => btoa(String.fromCharCode(...v));
function check(ok, reason = "Edgenet returned unexpected data.") {
  if (!ok) throw new Error(reason);
}
async function pin() {
  check(
    (await read("getGenesisHash", [])) === edgenetGenesis,
    "Edgenet identity changed.",
  );
}
async function read(method, params) {
  try {
    return await edgenetReadRpc(globalThis.fetch, method, params);
  } catch {
    throw Error("Cannot read the expected Edgenet record.");
  }
}
async function operation(method, params) {
  try {
    return await request(method, params);
  } catch {
    throw Error(
      method === "sendTransaction"
        ? "Submission not confirmed. Check the original transaction ID."
        : "Could not confirm Edgenet " + method + ".",
    );
  }
}
async function request(method, params) {
  const id = crypto.randomUUID();
  const response = await fetch("https://edgenet.solana.com", {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  check(response.status === 200 && response.body && !response.redirected);
  const data = new Uint8Array(65536);
  let size = 0;
  for await (const chunk of response.body) {
    check(size + chunk.length <= data.length);
    data.set(chunk, size);
    size += chunk.length;
  }
  const result = decodeRpcJson(method, data.subarray(0, size));
  check(
    result?.id === id &&
      result.jsonrpc === "2.0" &&
      !Object.hasOwn(result, "error") &&
      Object.hasOwn(result, "result"),
    "Edgenet did not confirm " + method + ".",
  );
  return result.result;
}
function slot(value, min = 1) {
  check(
    Number.isSafeInteger(value?.context?.slot) && value.context.slot >= min,
  );
  return value.context.slot;
}
async function wait(fn) {
  const end = Date.now() + 45_000;
  for (let i = 0; i < 36 && Date.now() < end; i++) {
    const v = await fn();
    if (v !== null) return v;
    await new Promise((resolve) => setTimeout(resolve, 1150));
  }
  throw Error(
    "Timed out waiting for Edgenet. Check the transaction ID before continuing.",
  );
}
async function accounts(addresses, minContextSlot = 1) {
  const response = await read("getMultipleAccounts", [
    addresses,
    { ...finalized, encoding: "base64", minContextSlot },
  ]);
  slot(response, minContextSlot);
  check(
    Array.isArray(response.value) &&
      response.value.length === 2 &&
      response.value[1] === null,
  );
  return response;
}
const elapsed = (t) => Math.round((performance.now() - t) * 1000) / 1000;
export async function rehearseEdgenetTransfer(options) {
  check(
    options &&
      Object.hasOwn(options, "sendOnEdgenet") &&
      options.sendOnEdgenet === true &&
      Object.keys(options).every((k) =>
        ["sendOnEdgenet", "lamports", "onStage"].includes(k),
      ),
    "Explicit Edgenet rehearsal consent required.",
  );
  const { lamports, onStage = () => {} } = options;
  check(
    Number.isSafeInteger(lamports) &&
      lamports >= 1_000_000 &&
      lamports <= 10_000_000 &&
      typeof onStage === "function",
    "Use 1,000,000 to 10,000,000 test lamports.",
  );
  onStage("network");
  await pin();
  const pair = ml_dsa44.keygen();
  try {
    const sender = deriveMlDsa44Address(pair.publicKey).address;
    const dest = ml_dsa44.keygen();
    dest.secretKey.fill(0);
    const recipient = deriveMlDsa44Address(dest.publicKey).address;
    check(recipient !== sender);
    const addresses = [sender, recipient];
    const fresh = await accounts(addresses);
    check(fresh.value[0] === null);
    const funding = 2 * (lamports + edgenetFee) + 1_000_000;
    onStage("funding");
    await pin();
    const faucetId = await operation("requestAirdrop", [
      sender,
      funding,
      finalized,
    ]);
    check(
      typeof faucetId === "string" &&
        faucetId.length <= 88 &&
        bs58.decodeUnsafe(faucetId)?.length === 64,
    );
    const funded = await wait(async () => {
      const response = await accounts(addresses, slot(fresh));
      if (response.value[0] === null) return null;
      check(
        response.value[0]?.lamports === funding &&
          response.value[0]?.owner === "11111111111111111111111111111111",
      );
      return response;
    });
    onStage("preflight");
    await pin();
    const commitment = "confirmed";
    const block = await read("getLatestBlockhash", [
      { commitment, minContextSlot: slot(funded) },
    ]);
    const min = slot(block, slot(funded));
    const message = buildEdgenetTransfer({
      sender,
      recipient,
      blockhash: block.value.blockhash,
      lamports: String(lamports),
    });
    const fee = await read("getFeeForMessage", [
      encode(message),
      { commitment, minContextSlot: min },
    ]);
    check(fee.value === edgenetFee, "Unexpected fee quote.");
    const beforeSign = performance.now();
    const signature = ml_dsa44.sign(message, pair.secretKey, {
      context: bs58.decode(sender),
    });
    const signMs = elapsed(beforeSign);
    pair.secretKey.fill(0);
    const wire = assembleEdgenetTransfer({
      message,
      publicKey: pair.publicKey,
      signature,
    });
    const { transactionId } = inspectEdgenetTransfer(wire);
    const wireBase64 = encode(wire);
    const simulation = await operation("simulateTransaction", [
      wireBase64,
      {
        encoding: "base64",
        commitment,
        minContextSlot: slot(fee, min),
        sigVerify: true,
        replaceRecentBlockhash: false,
      },
    ]);
    const minContextSlot = slot(simulation, slot(fee));
    check(
      simulation.value?.err === null &&
        Object.hasOwn(simulation.value, "unitsConsumed") &&
        Number.isSafeInteger(simulation.value.unitsConsumed) &&
        simulation.value.unitsConsumed > 0 &&
        (simulation.value.fee === undefined ||
          simulation.value.fee === edgenetFee),
      "The signed test payment failed preflight.",
    );
    checkEdgenetCompute(wire, simulation.value.unitsConsumed, simulation.value);
    await pin();
    onStage("sending", transactionId);
    const start = performance.now();
    const id = await operation("sendTransaction", [
      wireBase64,
      {
        encoding: "base64",
        skipPreflight: false,
        preflightCommitment: commitment,
        maxRetries: 0,
        minContextSlot,
      },
    ]);
    const acceptedMs = elapsed(start);
    check(
      id === transactionId,
      "Unexpected submission ID. Check the original ID.",
    );
    onStage("confirming", transactionId);
    const record = await wait(() =>
      read("getTransaction", [
        transactionId,
        { ...finalized, encoding: "base64", maxSupportedTransactionVersion: 2 },
      ]),
    );
    const observedMs = elapsed(start);
    await pin();
    const result = inspectEdgenetSettlement(record, {
      wire,
      transactionId,
      sender,
      recipient,
      lamports: String(lamports),
    });
    check(
      result.slot >= minContextSlot &&
        record.meta.preBalances[0] === funding &&
        record.meta.preBalances[1] === 0,
    );
    return {
      wire,
      record,
      transactionId,
      faucetId,
      signMs,
      acceptedMs,
      observedMs,
    };
  } finally {
    pair.secretKey.fill(0);
  }
}
