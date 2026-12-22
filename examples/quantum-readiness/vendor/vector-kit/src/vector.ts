/**
 * High-level helpers: create a Vector wallet, and sign + send `Verify`s + `Advance` + `Passthrough`
 * around any Kit instructions. Built from the lower-level pieces in this package; read them to
 * customise.
 */
import type {
  Address,
  GetAccountInfoApi,
  GetLatestBlockhashApi,
  GetSignatureStatusesApi,
  Instruction,
  Rpc,
  SendTransactionApi,
  Signature,
  TransactionSigner,
} from '@solana/kit';
import { isSignerRole } from '@solana/kit';

import { bytesEqual, sha256, utf8 } from './bytes.ts';
import { XMSS_PUBLIC_KEY_LEN, xmssNextKey } from './identity.ts';
import { advanceMessage } from './message.ts';
import {
  getAdvanceInstructions,
  getInitializeInstructions,
  getMigrateInstructions,
  getPassthroughInstruction,
  getSystemTransferInstruction,
  type PassthroughSigner,
  type VerifyEntry,
} from './instructions.ts';
import {
  signMessageFalcon512,
  signMessageHash,
  signMessageMlDsa44,
  type Falcon512Keypair,
  type HashSigner,
  type MlDsa44Keypair,
} from './keys.ts';
import { VECTOR_PROGRAM_ID, deriveVector, fetchVector, schemeOf, vectorRefAt, type Scheme, type VectorRef } from './scheme.ts';
import {
  V1_TRANSACTION_SIZE_LIMIT,
  assertV1Size,
  compileV1Transaction,
  sendV1Transaction,
  transactionSizeBytes,
  withRpcRetry,
  type RetryOptions,
  type SendOptions,
  type V1Config,
} from './transaction.ts';

/** A key that controls a Vector account. */
export type VectorKey =
  | { scheme: 'falcon512'; keypair: Pick<Falcon512Keypair, 'secretKey' | 'publicKey'> }
  | { scheme: 'mldsa44'; keypair: Pick<MlDsa44Keypair, 'secretKey' | 'publicKey'> }
  /**
   * XMSS: `identity` is the account's FIRST 41-byte key (it names the account forever); `signer` is the
   * key the account holds now. Every transaction names what the account holds next: by default the
   * same key at the leaf after the one that signs (taken from `signer.nextLeaf()`, or the account's
   * counter). Give `nextKey`, another 41-byte key, to rotate to it (at leaf 0). Leaf 255 must rotate.
   * A signature spends its leaf even if the transaction never lands.
   */
  | { scheme: 'xmss'; identity: Uint8Array; signer: HashSigner; nextKey?: Uint8Array }
  /**
   * Ed25519 (not post-quantum), for comparisons and migrations. `sign` signs the bytes it is given
   * (`"vector:" ‖ message`, 39 bytes) and returns the 64-byte signature.
   */
  | { scheme: 'ed25519'; publicKey: Uint8Array; sign: (bytes: Uint8Array) => Uint8Array };

/**
 * The public key a `VectorKey` names its account by: Falcon-512 the 897-byte wire key, ML-DSA-44 the
 * 1,312-byte key, XMSS the first 41-byte key. `deriveVector` and `identityOf` turn it
 * into the identity the address is derived from.
 */
export function vectorKeyIdentity(key: VectorKey): Uint8Array {
  switch (key.scheme) {
    case 'falcon512':
    case 'mldsa44':
      return key.keypair.publicKey;
    case 'ed25519':
      return key.publicKey;
    default:
      return key.identity;
  }
}

/** Derive the Vector account and system PDA a key controls (an account that never migrated). */
export function vectorRefFor(key: VectorKey, programId: Address = VECTOR_PROGRAM_ID): Promise<VectorRef> {
  return deriveVector(key.scheme, vectorKeyIdentity(key), programId);
}

/** Sign a transaction's 32-byte message with a key (prefix, hashing and padding per scheme). */
export function signMessage(key: VectorKey, message: Uint8Array): Uint8Array {
  if (message.length !== 32) throw new Error('The message is 32 bytes');
  switch (key.scheme) {
    case 'falcon512':
      return signMessageFalcon512(key.keypair, message);
    case 'mldsa44':
      return signMessageMlDsa44(key.keypair, message);
    case 'xmss':
      return signMessageHash(key.signer, message);
    case 'ed25519': {
      const prefixed = new Uint8Array(39);
      prefixed.set(utf8('vector:'));
      prefixed.set(message, 7);
      return key.sign(prefixed);
    }
  }
}
/** @deprecated Use `signMessage`: every signer signs the transaction's one message. */
export const signDigest = signMessage;

export interface AdvanceSignerInput {
  ref: VectorRef;
  key: VectorKey;
  /** The nonce it signs over: the Vector account's current `nonce`. */
  nonce: Uint8Array;
  /** XMSS (45 bytes: key ‖ next leaf u32 LE): what the account stores after the advance. */
  nextKey?: Uint8Array;
}

/**
 * Sign an advance for a transaction laid out as `[...pre, Verify × signers, Advance, ...post]`
 * (`post` normally starts with the passthrough). `feePayer` must be the transaction's fee payer.
 * Returns the `Verify`s followed by the `Advance`, and the message: what every key signed and every
 * signer's next nonce. Keys that use themselves up (XMSS) sign last, so none is spent if another
 * signer throws.
 */
export function signAdvanceInstructions(params: {
  programId?: Address;
  signers: readonly AdvanceSignerInput[];
  pre?: readonly Instruction[];
  post: readonly Instruction[];
  feePayer: Address;
  validUntil?: bigint | number;
}): { instructions: Instruction[]; message: Uint8Array } {
  const programId = params.programId ?? params.signers[0]?.ref.programId ?? VECTOR_PROGRAM_ID;
  const specs = params.signers.map((s) => {
    const { nextKeyLen, label } = s.ref.scheme;
    if (nextKeyLen && s.nextKey?.length !== nextKeyLen) throw new Error(`${label} needs a ${nextKeyLen}-byte next key`);
    return { vector: s.ref.vector, verifier: s.ref.verifier, nonce: s.nonce, nextKey: nextKeyLen ? s.nextKey : undefined };
  });
  const message = advanceMessage(programId, specs, params.pre ?? [], params.post, params.feePayer, params.validUntil);
  const signatures: Uint8Array[] = [];
  for (const rotates of [false, true]) {
    params.signers.forEach((s, i) => {
      if (s.ref.scheme.nextKeyLen > 0 === rotates) signatures[i] = signMessage(s.key, message);
    });
  }
  const entries: VerifyEntry[] = specs.map((spec, i) => ({ ...spec, signature: signatures[i]! }));
  return { instructions: getAdvanceInstructions(programId, message, entries, params.validUntil), message };
}

export interface VectorSigner {
  key: VectorKey;
  /** Derived from the key when omitted. Required for an account that migrated (`vectorRefAt`). */
  ref?: VectorRef;
  /**
   * What the passthrough signs as for this signer: true its system PDA, false the Vector account
   * itself. Default: the call's `asSystem`, else whichever of the two addresses the wrapped
   * instructions name as a signer (both if both), else the system PDA.
   */
  asSystem?: boolean;
}

/** Who the passthrough signs as, for each signer (see `VectorSigner.asSystem`). */
function passthroughSigners(
  signers: readonly { ref: VectorRef; asSystem?: boolean }[],
  inner: readonly Instruction[],
  asSystem?: boolean,
): PassthroughSigner[] {
  const signing = new Set<string>();
  for (const ix of inner) for (const m of ix.accounts ?? []) if (isSignerRole(m.role)) signing.add(m.address);
  return signers.flatMap(({ ref, asSystem: own }) => {
    const choice = own ?? asSystem;
    const entry = (system: boolean): PassthroughSigner => ({ vector: ref.vector, system: ref.system, asSystem: system });
    if (choice !== undefined) return [entry(choice)];
    const out: PassthroughSigner[] = [];
    if (signing.has(ref.vector)) out.push(entry(false));
    if (signing.has(ref.system) || out.length === 0) out.push(entry(true));
    return out;
  });
}

/** A message nobody signed, for sizing: any 32 bytes take the same room. */
const PLACEHOLDER_MESSAGE = sha256(utf8('vector-kit:placeholder-message'));

/** `Verify`s with zeroed signatures of the right lengths, and the `Advance`: exactly as long as the signed ones. */
function placeholderAdvance(
  programId: Address,
  specs: readonly { vector: Address; scheme: Scheme; nextKey?: Uint8Array }[],
  validUntil?: bigint | number,
): Instruction[] {
  return getAdvanceInstructions(
    programId,
    PLACEHOLDER_MESSAGE,
    specs.map((s) => ({
      vector: s.vector,
      verifier: s.scheme.verifier,
      nextKey: s.scheme.nextKeyLen ? (s.nextKey ?? new Uint8Array(s.scheme.nextKeyLen)) : undefined,
      signature: new Uint8Array(s.scheme.signatureLen),
    })),
    validUntil,
  );
}

/**
 * The exact wire size of the v1 transaction `[...pre, Verify × signers, Advance, Passthrough(instructions), ...post]`
 * paid by `feePayer`, computed with placeholder signatures: no key signs and no RPC is called. Use it
 * to see whether a set of signers fits in 4,096 bytes before you create keys or accounts. Only the
 * signers' `ref`s are needed.
 */
export function estimateVectorTransactionSize(params: {
  feePayer: Address;
  signers: readonly { ref: VectorRef; asSystem?: boolean }[];
  instructions: readonly Instruction[];
  asSystem?: boolean;
  programId?: Address;
  validUntil?: bigint | number;
  pre?: readonly Instruction[];
  post?: readonly Instruction[];
  config?: V1Config;
}): number {
  const programId = params.programId ?? params.signers[0]?.ref.programId ?? VECTOR_PROGRAM_ID;
  const passthrough = params.instructions.length
    ? [getPassthroughInstruction(programId, passthroughSigners(params.signers, params.instructions, params.asSystem), params.instructions)]
    : [];
  const advance = placeholderAdvance(
    programId,
    params.signers.map((s) => ({ vector: s.ref.vector, scheme: s.ref.scheme })),
    params.validUntil,
  );
  const tx = compileV1Transaction({
    feePayer: params.feePayer,
    instructions: [...(params.pre ?? []), ...advance, ...passthrough, ...(params.post ?? [])],
    config: params.config,
  });
  return transactionSizeBytes(tx);
}

/**
 * Read each signer's account, then build `[...pre, Verify × signers, Advance, Passthrough(instructions), ...post]`,
 * signed. Pure apart from the account reads (retried on HTTP 429 and network errors). Use it when you
 * send the transaction yourself. With no `instructions` there is no passthrough: the transaction only
 * moves the nonces, which cancels anything signed at them.
 *
 * Before any key signs, it computes the size of the v1 transaction made of exactly these instructions
 * (fee payer `feePayer`, `config` as you will send it, default limits otherwise) and throws
 * `TransactionTooLargeError` if it is over 4,096 bytes, so no XMSS leaf is spent on a
 * transaction that can never land. `sizeLimit: null` skips the check (e.g. if you split the
 * instructions yourself afterwards).
 *
 * Every signer signs one message that takes in every signer's nonce. If any signer's account
 * advances before this transaction lands, every signature in it is void.
 */
export async function buildVectorInstructions(params: {
  rpc: Rpc<GetAccountInfoApi>;
  feePayer: Address;
  signers: readonly VectorSigner[];
  instructions: readonly Instruction[];
  /** What the passthrough signs as, for every signer that does not say (see `VectorSigner.asSystem`). */
  asSystem?: boolean;
  programId?: Address;
  validUntil?: bigint | number;
  pre?: readonly Instruction[];
  post?: readonly Instruction[];
  /** The `transactionConfig` the transaction will be sent with (for the size check). */
  config?: V1Config;
  /** Default 4,096 (the v1 limit); null to skip the check. */
  sizeLimit?: number | null;
  retry?: RetryOptions;
}): Promise<{
  instructions: Instruction[];
  refs: VectorRef[];
  /** What every key signed, and every signer's nonce once the transaction lands. */
  message: Uint8Array;
  /** @deprecated One entry per signer, each equal to `message` (there is no per-signer digest any more). */
  digests: Uint8Array[];
  sizeBytes: number;
}> {
  const programId = params.programId ?? VECTOR_PROGRAM_ID;
  const refs = await Promise.all(params.signers.map((s) => s.ref ?? vectorRefFor(s.key, programId)));
  const inputs: AdvanceSignerInput[] = [];
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i]!;
    const { key } = params.signers[i]!;
    if (schemeOf(key.scheme) !== ref.scheme) throw new Error(`Signer ${i}: key scheme does not match its Vector account`);
    const account = await withRpcRetry('getAccountInfo', () => fetchVector(params.rpc, ref.vector, { programIds: [programId] }), params.retry);
    if (!account) throw new Error(`Vector account ${ref.vector} (${ref.scheme.label}) does not exist under ${programId}; initialize it first`);
    if (!account.initialized) throw new Error(`Vector account ${ref.vector} is not finished: send the rest of its initialize instructions first`);
    if (account.verifier !== ref.verifier) {
      throw new Error(`Vector account ${ref.vector} names verifier ${account.verifier} (${account.scheme ?? 'unknown scheme'}), not ${ref.scheme.label}`);
    }
    let nextKey: Uint8Array | undefined;
    if (key.scheme === 'xmss') {
      const counter = account.nextLeaf ?? 0;
      key.signer.requireNextLeafAtLeast?.(counter);
      const leaf = key.signer.nextLeaf?.() ?? counter;
      if (key.nextKey) {
        if (key.nextKey.length !== XMSS_PUBLIC_KEY_LEN) throw new Error('XMSS nextKey must be a 41-byte public key (the key to rotate to)');
        nextKey = xmssNextKey(key.nextKey, 0);
        if (bytesEqual(key.nextKey, account.currentKey!)) nextKey = undefined;
      }
      if (!nextKey) {
        if (leaf >= 255) throw new Error('This XMSS key is at its last leaf: give nextKey, a new 41-byte key, to rotate to');
        nextKey = xmssNextKey(account.currentKey!, leaf + 1);
      }
    }
    inputs.push({ ref, key, nonce: account.nonce, nextKey });
  }
  const passthrough = params.instructions.length
    ? [
        getPassthroughInstruction(
          programId,
          passthroughSigners(
            refs.map((ref, i) => ({ ref, asSystem: params.signers[i]!.asSystem })),
            params.instructions,
            params.asSystem,
          ),
          params.instructions,
        ),
      ]
    : [];
  const post = [...passthrough, ...(params.post ?? [])];
  const pre = params.pre ?? [];

  // Size first, with placeholder signatures of the exact lengths: nothing has signed yet.
  const placeholder = placeholderAdvance(
    programId,
    inputs.map((s) => ({ vector: s.ref.vector, scheme: s.ref.scheme, nextKey: s.nextKey })),
    params.validUntil,
  );
  const sizeBytes = transactionSizeBytes(compileV1Transaction({ feePayer: params.feePayer, instructions: [...pre, ...placeholder, ...post], config: params.config }));
  const limit = params.sizeLimit === undefined ? V1_TRANSACTION_SIZE_LIMIT : params.sizeLimit;
  if (limit !== null) {
    assertV1Size(sizeBytes, limit, `No post-quantum key signed it, so no XMSS leaf was used. Signers: ${refs.map((r) => r.scheme.name).join(' + ')}.`);
  }

  const { instructions, message } = signAdvanceInstructions({
    programId,
    signers: inputs,
    pre,
    post,
    feePayer: params.feePayer,
    validUntil: params.validUntil,
  });
  return { instructions: [...pre, ...instructions, ...post], refs, message, digests: refs.map(() => message), sizeBytes };
}

/**
 * The one-call path for players and reference solutions: one `Verify` per signer, the `Advance`, and a
 * `Passthrough` wrapping `instructions`, in one v1 transaction paid by `payer` (Ed25519), sent and
 * confirmed. Returns the signature, the exact wire size and the Vector refs. Checks the size before any
 * key signs; retries the RPC on HTTP 429; `onSignature` sees the signature before the wait for
 * confirmation (see `sendAndConfirmV1`).
 */
export async function sendVectorTransaction(
  params: {
    rpc: Rpc<GetAccountInfoApi & SendTransactionApi & GetSignatureStatusesApi & GetLatestBlockhashApi>;
    payer: TransactionSigner;
    signers: readonly VectorSigner[];
    instructions: readonly Instruction[];
    asSystem?: boolean;
    programId?: Address;
    validUntil?: bigint | number;
    pre?: readonly Instruction[];
    post?: readonly Instruction[];
    config?: V1Config;
  } & SendOptions,
): Promise<{ signature: Signature; sizeBytes: number; refs: VectorRef[]; message: Uint8Array; digests: Uint8Array[] }> {
  const built = await buildVectorInstructions({ ...params, feePayer: params.payer.address });
  const { signature, sizeBytes } = await sendV1Transaction({ ...params, feePayer: params.payer, instructions: built.instructions });
  return { signature, sizeBytes, refs: built.refs, message: built.message, digests: built.digests };
}

/**
 * Create the Vector account for `key` (ML-DSA-44 takes three `initialize` calls, still one
 * transaction, about 1.1M CU) and optionally fund its system PDA (the wallet) with `fundLamports`
 * from `payer`. `Initialize` is idempotent: on an account that already exists and is finished it
 * changes nothing.
 */
export async function createVectorWallet(
  params: {
    rpc: Rpc<SendTransactionApi & GetSignatureStatusesApi & GetLatestBlockhashApi>;
    payer: TransactionSigner;
    key: VectorKey;
    fundLamports?: bigint;
    programId?: Address;
    config?: V1Config;
  } & SendOptions,
): Promise<{ ref: VectorRef; signature: Signature; sizeBytes: number }> {
  const ref = await vectorRefFor(params.key, params.programId ?? VECTOR_PROGRAM_ID);
  const instructions = getInitializeInstructions(ref, params.payer);
  if (params.fundLamports && params.fundLamports > 0n) {
    instructions.push(getSystemTransferInstruction(params.payer, ref.system, params.fundLamports));
  }
  const { signature, sizeBytes } = await sendV1Transaction({ ...params, feePayer: params.payer, instructions });
  return { ref, signature, sizeBytes };
}

/**
 * Give a Vector account another key, of the same scheme or another (`Migrate`). The address, the
 * system PDA and everything they hold or control stay; only the key and the verifier in the header
 * change. One v1 transaction: `[Verify, Advance, Passthrough(Migrate), ...Initialize]`, signed by the
 * key the account holds **now** (`signer`), paid by `payer`. Migrating to ML-DSA-44 adds two
 * `Initialize` calls after the passthrough (about 1.1M CU in all).
 *
 * The new key does not sign here, and nothing checks that anyone can sign with it: an account
 * migrated to a key that is lost is lost. The program refuses a migration in the slot the account was
 * created or last migrated in (`VectorError.FreshVector`).
 *
 * Returns `ref`, the account's ref under the new key (same `vector` and `system`): pass it as
 * `{ key: newKey, ref }` to every later call, because the address can no longer be derived from the
 * key.
 */
export async function migrateVectorWallet(
  params: {
    rpc: Rpc<GetAccountInfoApi & SendTransactionApi & GetSignatureStatusesApi & GetLatestBlockhashApi>;
    payer: TransactionSigner;
    /** The key the account holds now (with its `ref` if it migrated before). */
    signer: VectorSigner;
    /** The key it holds afterwards. */
    newKey: VectorKey;
    programId?: Address;
    validUntil?: bigint | number;
    config?: V1Config;
  } & SendOptions,
): Promise<{ ref: VectorRef; signature: Signature; sizeBytes: number; message: Uint8Array }> {
  const programId = params.programId ?? VECTOR_PROGRAM_ID;
  const current = params.signer.ref ?? (await vectorRefFor(params.signer.key, programId));
  const ref = await vectorRefAt(current.vector, params.newKey.scheme, vectorKeyIdentity(params.newKey), programId);
  const [migrate, ...later] = getMigrateInstructions(ref, params.payer);
  const { signature, sizeBytes, message } = await sendVectorTransaction({
    ...params,
    programId,
    signers: [{ key: params.signer.key, ref: current, asSystem: false }],
    instructions: [migrate!],
    post: later,
  });
  return { ref, signature, sizeBytes, message };
}
