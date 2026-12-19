// Internal accounting step after authenticated inclusion. Only the caller's
// independent validator replay can supply execution. The signed transaction
// and finality certificate alone do not commit to these balance changes.
import bs58 from "bs58";
import { compareSolanaMessage } from "./compare.js";
import {
  edgenetFee,
  edgenetGenesis,
  inspectEdgenetTransfer,
} from "./edgenet.js";
import { block } from "./finality-core.js";
import { reviewTransfer } from "./transfer.js";
import { address, amount, fields } from "./wire.js";

const coordinates = ["firstShredIndex", "entryIndex", "transactionIndex"];
const location = ["genesisHash", "slot", "blockId", ...coordinates];
const intentFields = [
  "transactionId",
  "sender",
  "recipient",
  "lamports",
  "maxFeeLamports",
];

function check(ok, message) {
  if (!ok) throw Error(message);
}

function validTransactionId(id) {
  if (typeof id !== "string" || id.length < 64 || id.length > 88) return false;
  if (/^[0-9a-f]{64}$/.test(id)) return true;
  const bytes = bs58.decodeUnsafe(id);
  return (
    bytes?.length === 64 && bytes.some(Boolean) && bs58.encode(bytes) === id
  );
}

export function snapshotIntent(input) {
  const intent = fields(input, intentFields);
  const { sender, recipient, transactionId, lamports, maxFeeLamports } = intent;
  check(
    address(sender) !== address(recipient) && validTransactionId(transactionId),
    "Expected distinct transfer accounts and a canonical transaction ID.",
  );
  amount(lamports);
  amount(maxFeeLamports);
  return Object.freeze(intent);
}

function wireBytes(input) {
  // Only the two supported single-signer envelopes and the Edgenet profile.
  const error = "Expected a supported signed SOL transfer.";
  check(
    input instanceof Uint8Array &&
      ArrayBuffer.isView(input) &&
      input.buffer instanceof ArrayBuffer &&
      [215, 217, 3898].includes(input.length),
    error,
  );
  const wire = new Uint8Array(input);
  check([215, 217, 3898].includes(wire.length), error);
  return wire;
}

function balances(input) {
  // Preserve every lamport, including values above Number.MAX_SAFE_INTEGER.
  // Only ordinary dense arrays of the three static account balances.
  const error = "Expected three decimal u64 replay balances.";
  check(
    Array.isArray(input) &&
      Object.getPrototypeOf(input) === Array.prototype &&
      input.length === 3 &&
      Reflect.ownKeys(input).length === 4,
    error,
  );
  return [0, 1, 2].map((i) => {
    const field = Object.getOwnPropertyDescriptor(input, i);
    check(field?.enumerable && Object.hasOwn(field, "value"), error);
    return field.value === "0" ? 0n : amount(field.value);
  });
}

function verifySignedTransfer(wire, genesisHash, intent, fee) {
  const { transactionId, sender, recipient, lamports } = intent;
  const mismatch = "Signed transfer does not match the expected SOL payment.";
  if (wire.length === 3898) {
    check(
      genesisHash === edgenetGenesis && fee === BigInt(edgenetFee),
      "Unexpected network or fee for the Edgenet transfer profile.",
    );
    const typed = inspectEdgenetTransfer(wire);
    check(
      typed.transactionId === transactionId &&
        typed.sender === sender &&
        typed.recipient === recipient &&
        typed.lamports === lamports,
      mismatch,
    );
    return { format: "edgenet-v2", signatureScheme: "ML-DSA-44" };
  }

  // The first signature identifies a legacy/v0 transaction. The strict
  // transfer decoder reconstructs the sole permitted instruction byte for byte.
  check(
    wire[0] === 1 && bs58.encode(wire.subarray(1, 65)) === transactionId,
    mismatch,
  );
  const message = wire.subarray(65);
  const policy = { genesisHash, sender, recipient, maxLamports: lamports };
  const transfer = reviewTransfer(message, policy);
  check(transfer.lamports === lamports, mismatch);
  const comparison = compareSolanaMessage({
    message,
    policy,
    candidate: wire,
    format: "transaction",
  });
  check(comparison.matches && comparison.signature === "verified", mismatch);
  return { format: transfer.format, signatureScheme: "Ed25519" };
}

export function verifyReplaySettlement(input) {
  const expected = fields(input, [...location, "wire", "intent", "execution"]);
  const intent = snapshotIntent(expected.intent);
  const execution = fields(expected.execution, [
    ...location,
    "wire",
    "retained",
    "err",
    "feeLamports",
    "preBalances",
    "postBalances",
  ]);
  address(expected.genesisHash);
  block({ slot: expected.slot, blockId: expected.blockId });
  for (const key of coordinates) {
    const n = expected[key];
    check(
      Number.isInteger(n) && n >= 0 && n <= 0xffffffff && !Object.is(n, -0),
      "Invalid transaction location.",
    );
  }
  const wire = wireBytes(expected.wire);
  const replayed = wireBytes(execution.wire);
  check(
    location.every((key) => Object.is(execution[key], expected[key])) &&
      wire.length === replayed.length &&
      wire.every((byte, i) => byte === replayed[i]),
    "Validator replay does not match the included transaction.",
  );
  check(
    execution.retained === true,
    "Validator replay must retain this exact transaction after parent changes.",
  );
  check(
    execution.err === null,
    "Validator replay did not confirm successful execution.",
  );
  const fee = amount(execution.feeLamports);
  check(
    fee <= BigInt(intent.maxFeeLamports),
    "Transfer fee exceeds the approved limit.",
  );
  const signed = verifySignedTransfer(wire, expected.genesisHash, intent, fee);
  const before = balances(execution.preBalances);
  const after = balances(execution.postBalances);
  const debit = before[0] - after[0];
  const credit = after[1] - before[1];
  check(
    credit === BigInt(intent.lamports) &&
      debit === credit + fee &&
      before[2] === after[2],
    "Replay balances disagree with the signed SOL transfer or fee.",
  );
  return Object.freeze({
    kind: "sol-transfer",
    ...signed,
    transactionId: intent.transactionId,
    sender: intent.sender,
    recipient: intent.recipient,
    lamports: intent.lamports,
    feeLamports: execution.feeLamports,
    payerDebitLamports: String(debit),
    recipientCreditLamports: String(credit),
  });
}
