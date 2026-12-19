// Restrict this profile to one native System transfer on the pinned test cluster.
// The wire format has no genesis field. The operator must pin its RPC and
// verify the recent blockhash against that genesis before signing.
import bs58 from "bs58";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { address, amount, fields } from "./wire.js";
import {
  deriveMlDsa44Address,
  inspectTypedTransaction,
} from "./typed-signers.js";

export const edgenetGenesis = "wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk";
export const edgenetFee = 5000;
const system = new Uint8Array(32);
const domain = new TextEncoder().encode("solana-tx-message-v1");
function check(ok, reason = "Invalid Edgenet transfer.") {
  if (!ok) throw Error(reason);
}

export function buildEdgenetTransfer(input) {
  const { sender, recipient, blockhash, lamports } = fields(input, [
    "sender",
    "recipient",
    "blockhash",
    "lamports",
  ]);
  const value = amount(lamports);
  check(sender !== recipient && value <= 1000000000n);
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, value, true);
  return concatBytes(
    Uint8Array.of(130, 1, 0, 1, 12, 0, 0, 0),
    bs58.decode(address(blockhash)),
    Uint8Array.of(1, 3),
    bs58.decode(address(sender)),
    bs58.decode(address(recipient)),
    system,
    Uint8Array.of(0x20, 0x4e, 0, 0, 0, 0, 1, 0), // 20k CU and 64 KiB loaded
    Uint8Array.of(2, 2, 12, 0, 0, 1),
    data,
  );
}

export function inspectEdgenetMessage(message) {
  check(message instanceof Uint8Array && message.length === 164);
  const bytes = new Uint8Array(message);
  const transfer = {
    sender: bs58.encode(bytes.subarray(42, 74)),
    recipient: bs58.encode(bytes.subarray(74, 106)),
    blockhash: bs58.encode(bytes.subarray(8, 40)),
    lamports: String(new DataView(bytes.buffer).getBigUint64(156, true)),
  };
  const canonical = buildEdgenetTransfer(transfer);
  check(bytes.every((b, i) => b === canonical[i]));
  // This ID format is specific to the Edgenet build, not a mainnet pin.
  return Object.freeze({
    ...transfer,
    transactionId: bytesToHex(blake3(concatBytes(domain, bytes))),
  });
}

export function inspectEdgenetTransfer(wire) {
  check(wire instanceof Uint8Array && wire.length === 3898);
  const bytes = new Uint8Array(wire);
  const transfer = inspectEdgenetMessage(bytes.subarray(0, 164));
  const typed = inspectTypedTransaction(bytes);
  check(
    typed.signaturesVerified &&
      typed.allMlDsa44 &&
      typed.signers.length === 1 &&
      typed.feePayer.canonical &&
      typed.feePayer.address === transfer.sender &&
      typed.messageBytes === 164,
  );
  return Object.freeze({
    ...transfer,
    version: 2,
    feePayer: typed.feePayer.address,
    feePayerScheme: typed.feePayer.scheme,
    messageSha256: typed.messageSha256,
    signaturesVerified: true,
  });
}

// Signers stay with the caller. Only a valid address-bound signature for the
// exact transfer can be attached. This helper has no submission path.
export function assembleEdgenetTransfer(input) {
  const { message, publicKey, signature } = fields(input, [
    "message",
    "publicKey",
    "signature",
  ]);
  const { sender } = inspectEdgenetMessage(message);
  const { address, bump } = deriveMlDsa44Address(publicKey);
  check(
    address === sender &&
      signature instanceof Uint8Array &&
      signature.length === 2420,
  );
  const wire = concatBytes(
    message,
    Uint8Array.of(1, bump),
    publicKey,
    signature,
  );
  inspectEdgenetTransfer(wire);
  return wire;
}
