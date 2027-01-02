// Settlement is an observation from the pinned RPC, not a property of a signature.
import {
  edgenetFee,
  edgenetGenesis,
  inspectEdgenetTransfer,
} from "./edgenet.js";
import { edgenetReadRpc } from "./devnet-rpc.js";
import { denseArray, executionRecord, ownField } from "./readiness-archive.js";
import { checkEdgenetCompute } from "./readiness-inspect.js";
import { fields } from "./wire.js";

function check(ok) {
  if (!ok) throw Error("Edgenet transaction or balance mismatch.");
}
const encode = (wire) => btoa(String.fromCharCode(...wire));
const balances = (values) =>
  denseArray(values, 3) &&
  [0, 1, 2].every((i) => Number.isSafeInteger(values[i]) && values[i] >= 0);
function validate(expected) {
  const { transactionId, wire, sender, recipient, lamports } = fields(
    expected,
    ["transactionId", "wire", "sender", "recipient", "lamports"],
  );
  check(wire instanceof Uint8Array && wire.length === 3898);
  const copy = new Uint8Array(wire);
  const result = inspectEdgenetTransfer(copy);
  check(
    result.transactionId === transactionId &&
      result.sender === sender &&
      result.recipient === recipient &&
      result.lamports === lamports,
  );
  return { result, wire: copy };
}
function inspect(record, { result, wire }, finalized) {
  if (record === null)
    throw Object.assign(Error("No finalized Edgenet transaction found."), {
      code: "QAVVI_NOT_FINALIZED",
    });
  const { version, slot, transaction, meta } = executionRecord(record, result);
  check(
    version === 2 &&
      Number.isSafeInteger(slot) &&
      slot > 0 &&
      denseArray(transaction, 2) &&
      transaction[0] === encode(wire) &&
      transaction[1] === "base64",
  );
  check(
    meta?.err === null &&
      meta.returnData == null &&
      meta.fee === edgenetFee &&
      balances(meta.preBalances) &&
      balances(meta.postBalances),
  );
  checkEdgenetCompute(wire, Object.hasOwn(meta, "computeUnitsConsumed") ? meta.computeUnitsConsumed : null, meta);
  if (Object.hasOwn(meta, "status"))
    check(ownField(meta.status, "Ok") === null && Object.keys(meta.status).length === 1);
  if (meta.loadedAddresses != null) {
    const { writable, readonly } = fields(meta.loadedAddresses, [
      "writable",
      "readonly",
    ]);
    check(denseArray(writable, 0) && denseArray(readonly, 0));
  }
  for (const group of [
    meta.innerInstructions,
    meta.preTokenBalances,
    meta.postTokenBalances,
    meta.rewards,
  ])
    check(group == null || (Array.isArray(group) && group.length === 0));
  const [before, to, system] = meta.preBalances;
  const [after, received, systemAfter] = meta.postBalances;
  check(
    BigInt(before) - BigInt(after) ===
      BigInt(result.lamports) + BigInt(meta.fee) &&
      BigInt(received) - BigInt(to) === BigInt(result.lamports) &&
      system === systemAfter,
  );
  return Object.freeze({
    ...result,
    slot,
    feeLamports: meta.fee,
    payerDebitLamports: before - after,
    recipientCreditLamports: received - to,
    finalized,
  });
}
export function inspectEdgenetSettlement(record, expected) {
  return inspect(record, validate(expected), false);
}
export async function verifyEdgenetSettlement(expected) {
  const verified = validate(expected);
  const read = (method, params) =>
    edgenetReadRpc(globalThis.fetch, method, params);
  check((await read("getGenesisHash", [])) === edgenetGenesis);
  const record = await read("getTransaction", [
    verified.result.transactionId,
    {
      encoding: "base64",
      maxSupportedTransactionVersion: 2,
      commitment: "finalized",
    },
  ]);
  return inspect(record, verified, true);
}
