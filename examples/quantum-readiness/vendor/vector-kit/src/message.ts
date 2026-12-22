/**
 * What a Vector account signs: one 32-byte message for the whole transaction, which `Advance`
 * recomputes from the instructions sysvar and the signers' nonces.
 *
 *   message = SHA256(every instruction but the Verifys, as the sysvar holds them ‖ advance index u16 LE)
 *   message = SHA256(message ‖ nonce ‖ 0, or 1 ‖ nextKey)        once for each signer, in order
 *   signed  = "vector:" ‖ message            Ed25519, Falcon-512 and ML-DSA-44 sign these 39 bytes
 *           = SHA256("vector:" ‖ message)     XMSS signs these 32 bytes
 *
 * Every signer signs the same message, and it becomes every signer's next nonce. Each `Verify` names
 * it as its second account.
 *
 * Covered: every instruction outside the `Verify`s (program, accounts with their signer and
 * writable flags as the whole transaction has them, data), so the `Advance` with its `validUntil`
 * and the `Passthrough` with everything it runs; the position of the `Advance`; each signer's nonce
 * and next key. Not covered: the blockhash, the v1 `transactionConfig` (compute and loaded-data
 * limits, priority fee: a v1 transaction keeps them outside its instructions), the order of the
 * account keys, the fee payer unless an instruction names it, and the signatures in the `Verify`s.
 *
 * Ported from the Vector TypeScript SDK (`sdk/ts/src/execute.ts` of
 * https://github.com/tiago18c/vector, branch airlock/multi-repo),
 * Copyright (c) 2026 Blueshift Labs Limited, MIT License.
 */
import type { Address, Instruction } from '@solana/kit';

import { concatBytes, sha256 } from './bytes.ts';
import { getAdvanceInstruction, promoteToMessageFlags, serializeSysvarInstruction, verifyPrefix } from './instructions.ts';

export const SIGNED_PREFIX = new TextEncoder().encode('vector:');

/** `"vector:" ‖ message` (39 bytes): what Ed25519, Falcon-512 and ML-DSA-44 sign. */
export function signedMessage(message: Uint8Array): Uint8Array {
  return concatBytes(SIGNED_PREFIX, message);
}

/** `SHA256("vector:" ‖ message)`: what XMSS (which signs 32 bytes) signs. */
export function signedDigest(message: Uint8Array): Uint8Array {
  return sha256(signedMessage(message));
}

/**
 * The first half of the message: `SHA256(instructions ‖ advanceIndex)`.
 *
 * `instructions` are the transaction's instructions **without the `Verify`s**, in order, with the
 * `advance` among them. `advanceIndex` is the advance's index in the real transaction, `Verify`s
 * counted: (instructions before the `Verify`s) + (number of signers). `feePayer` matters only when
 * it is also an account of one of the instructions.
 *
 * Flags are merged over these instructions as the runtime does for the whole message. Like the
 * reference SDK this does not model the runtime's demotion of a writable account that is also an
 * invoked program or a reserved address: do not mark those writable in a Vector transaction.
 */
export function transactionHash(instructions: readonly Instruction[], advanceIndex: number, feePayer?: Address): Uint8Array {
  return hashAsSysvar(promoteToMessageFlags(instructions, feePayer), advanceIndex);
}

/** Hash instructions whose roles already are the message-level flags. */
function hashAsSysvar(instructions: readonly Instruction[], advanceIndex: number): Uint8Array {
  if (!Number.isInteger(advanceIndex) || advanceIndex < 0 || advanceIndex > 0xffff) throw new Error('advanceIndex must fit a u16');
  return sha256(...instructions.map(serializeSysvarInstruction), Uint8Array.of(advanceIndex & 0xff, advanceIndex >> 8));
}

/** What each signer adds to the message. */
export interface MessageSigner {
  /**
   * The nonce it signs over: its account's `nonce`, or over a nonce account
   * `signedNonce(nonceAccount.nonce, account.nonce)`.
   */
  nonce: Uint8Array;
  /** What its `Verify` carries as the next key (XMSS: 45 bytes); omit for a key that stays. */
  nextKey?: Uint8Array;
}

/** The second half: `message = SHA256(message ‖ nonce ‖ verify prefix)` for each signer, in the advance's order. */
export function foldSigners(transactionHash: Uint8Array, signers: readonly MessageSigner[]): Uint8Array {
  return signers.reduce((message, s) => {
    if (s.nonce.length !== 32) throw new Error('A nonce is 32 bytes');
    return sha256(message, s.nonce, verifyPrefix(s.nextKey));
  }, transactionHash);
}

export interface AdvanceSignerSpec extends MessageSigner {
  vector: Address;
  nonceAccount?: Address;
}

/**
 * The message every signer of one advance signs, for a transaction laid out as
 * `[...pre, Verify × signers, Advance, ...post]` (`post` normally starts with the passthrough). It is
 * also every signer's next nonce.
 */
export function advanceMessage(
  programId: Address,
  signers: readonly AdvanceSignerSpec[],
  pre: readonly Instruction[],
  post: readonly Instruction[],
  feePayer?: Address,
  validUntil?: bigint | number,
): Uint8Array {
  const advance = getAdvanceInstruction(programId, signers, validUntil);
  return foldSigners(transactionHash([...pre, advance, ...post], pre.length + signers.length, feePayer), signers);
}

/**
 * The message of a whole instruction list that already holds its `Verify`s: the `advance` is at
 * `advanceIndex`, with one `Verify` right before it for each of `signers` (in the advance's order).
 * Use it to check a transaction someone else built: the result must equal the message every
 * `Verify` names (its second account).
 */
export function transactionMessage(
  instructions: readonly Instruction[],
  advanceIndex: number,
  signers: readonly MessageSigner[],
  feePayer?: Address,
): Uint8Array {
  const firstVerify = advanceIndex - signers.length;
  if (firstVerify < 0 || !instructions[advanceIndex]) throw new Error(`No advance with ${signers.length} Verify(s) before it at index ${advanceIndex}`);
  // Flags are those of the whole transaction, `Verify`s included (a `Verify` may list further accounts).
  const all = promoteToMessageFlags(instructions, feePayer);
  return foldSigners(hashAsSysvar([...all.slice(0, firstVerify), ...all.slice(advanceIndex)], advanceIndex), signers);
}
