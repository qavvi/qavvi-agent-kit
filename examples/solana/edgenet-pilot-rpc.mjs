// Shared only by the disposable Edgenet pilots. Excluded from the Capsules SDK.
import { setTimeout as delay } from "node:timers/promises";
import { edgenetGenesis, edgenetFee } from "../../src/capsules/edgenet.js";

const final = { commitment: "finalized" };
// Never print a raw RPC response, provider exception, or JSON parser error.
class PilotError extends Error {}
function check(ok, reason) {
  if (!ok) throw new PilotError(reason);
}
const encoding = {
  encoding: "base64",
  maxSupportedTransactionVersion: 2,
  ...final,
};
async function rpc(method, params = []) {
  const id = crypto.randomUUID();
  const response = await fetch("https://edgenet.solana.com", {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  check(
    response.ok && response.body && !response.redirected,
    method + " unavailable",
  );
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= 65536, "Oversized RPC response");
    parts.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(parts).toString("utf8"));
  check(value.id === id && value.jsonrpc === "2.0", "Wrong RPC response");
  check(!Object.hasOwn(value, "error"), method + " returned an RPC error");
  check(Object.hasOwn(value, "result"), "Missing result");
  return value.result;
}
async function pin() {
  check((await rpc("getGenesisHash")) === edgenetGenesis, "Wrong network");
}
async function waitFor(read) {
  for (let i = 0; i < 40; i++) {
    const record = await read();
    if (record !== null) return record;
    await delay(1100);
  }
  throw new PilotError(
    "Finality pending. Inspect the recorded ID before any further action.",
  );
}
async function submitOnce(
  wire,
  id,
  deadline,
  minContextSlot,
  expectedFee = edgenetFee,
) {
  await pin();
  check(Date.now() < deadline, "Approval expired");
  check(
    Number.isSafeInteger(minContextSlot) && minContextSlot > 0,
    "Invalid review slot",
  );
  const sim = await rpc("simulateTransaction", [
    wire,
    {
      encoding: "base64",
      sigVerify: true,
      replaceRecentBlockhash: false,
      commitment: "confirmed",
      minContextSlot,
    },
  ]);
  check(sim?.value?.err === null, "Simulation failed");
  check(
    Number.isSafeInteger(sim.context?.slot) &&
      sim.context.slot >= minContextSlot &&
      Number.isSafeInteger(sim.value.unitsConsumed) &&
      sim.value.unitsConsumed > 0 &&
      Date.now() < deadline,
    "Invalid or late simulation",
  );
  console.log("Simulation passed. Sending once", id);
  const sent = await rpc("sendTransaction", [
    wire,
    {
      encoding: "base64",
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 0,
      minContextSlot: sim.context.slot,
    },
  ]);
  check(sent === id, "Unexpected transaction identifier");
  const record = await waitFor(() => rpc("getTransaction", [id, encoding]));
  check(
    Number.isSafeInteger(record?.slot) &&
      record.slot >= minContextSlot &&
      record.transaction?.[0] === wire &&
      record.transaction[1] === "base64" &&
      record.meta?.err === null &&
      record.meta.fee === expectedFee,
    "Finalized bytes or execution mismatch",
  );
  return record;
}

export { PilotError, check, rpc, pin, waitFor, submitOnce };
