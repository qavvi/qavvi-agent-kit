/** Local VM fixture only. This SDK does not submit transactions. */
export const launchGuardProgram: "HVA8woqtGdvaDBy6ULphjnRfoWYCuLoKzQVdpKtjatBA";
export const launchGuardToken2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export type GuardTokenProgram =
  | typeof launchGuardToken2022
  | "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

export function launchGuardAta(
  owner: string,
  mint: string,
  tokenProgram?: GuardTokenProgram,
): string;

export interface LaunchGuardPolicy {
  readonly creator: string;
  readonly mint: string;
  /** Omit for classic SPL. Token-2022 support is restricted to immutable profiles. */
  readonly tokenProgram?: GuardTokenProgram;
  /** ML-DSA-44 verifying key (1312 bytes). */
  readonly publicKey: Uint8Array;
  /** Earliest release time in Unix seconds. */
  readonly unlockAt: number;
  /** 86400 to 31536000, inclusive. */
  readonly noticeSeconds: number;
  /** Positive decimal string. Quantities are raw token units throughout. */
  readonly capAmount: string;
}

export interface LaunchGuardInstruction {
  readonly program: typeof launchGuardProgram;
  readonly keys: readonly {
    readonly address: string;
    readonly signer: boolean;
    readonly writable: boolean;
  }[];
  readonly data: Uint8Array;
}

/** Prepend one compute-limit instruction to the final grow or queue transaction. */
export function launchGuardComputeBudget(operation: "prepare" | "queue"): {
  readonly program: "ComputeBudget111111111111111111111111111111";
  readonly keys: readonly [];
  readonly data: Uint8Array;
};

export interface LaunchGuardWithdrawal {
  /** Decimal string. Current nonce, before queueing. */
  readonly nonce: string;
  readonly amount: string;
  readonly slot: number;
  /** Inclusive, at most 150 slots after slot. */
  readonly validUntilSlot: number;
}

export interface LaunchGuardCondition {
  readonly minLocked: string;
  /** Positive, strictly below the notice period. */
  readonly horizonSeconds: number;
  readonly slot: number;
  readonly validUntilSlot: number;
  readonly expectedNonce: string;
  readonly requireNoPending: boolean;
}

export interface LaunchGuardAccount {
  readonly address: string;
  readonly owner: string;
  readonly executable: false;
  readonly data: Uint8Array;
}

/** Normalize all three accounts and the clock from one trusted bank. */
export interface LaunchGuardSnapshot {
  readonly guard: LaunchGuardAccount;
  readonly mint: LaunchGuardAccount;
  readonly vault: LaunchGuardAccount;
  readonly now: number;
  readonly slot: number;
}

interface LaunchGuardAddresses {
  readonly guard: string;
  readonly vault: string;
  readonly destination: string;
}

export interface LaunchGuardState
  extends LaunchGuardAddresses,
    Omit<LaunchGuardPolicy, "publicKey"> {
  readonly tokenProgram: GuardTokenProgram;
  readonly nonce: string;
  readonly pendingAmount: string;
  readonly executeAfter: number;
  readonly nextAllowedAt: number;
}

export interface LaunchGuardInspection extends LaunchGuardState {
  readonly balance: string;
  readonly locked: string;
  readonly horizonEnd: number;
  readonly slot: number;
}

export function deriveLaunchGuard(
  policy: LaunchGuardPolicy,
): LaunchGuardAddresses & {
  readonly keyHash: Uint8Array;
};

/** Returns init, two key uploads and two grows. No ATA creation or token transfer. */
export function initializeLaunchGuard(
  policy: LaunchGuardPolicy,
): LaunchGuardInstruction[];

/** Sign this digest with pure ML-DSA-44 and an empty context. */
export function launchGuardQueueDigest(
  policy: LaunchGuardPolicy,
  withdrawal: LaunchGuardWithdrawal,
): Uint8Array;

/** Checks the signature locally and returns four signature uploads and one queue. */
export function queueLaunchGuard(
  policy: LaunchGuardPolicy,
  withdrawal: LaunchGuardWithdrawal,
  signature: Uint8Array,
): LaunchGuardInstruction[];

/** Build a permissionless release to the creator ATA using the post-queue nonce. */
export function executeLaunchGuard(
  policy: LaunchGuardPolicy,
  expectedNonce: string,
): LaunchGuardInstruction;

/** Include this instruction in the purchase transaction. */
export function assertLaunchGuard(
  policy: LaunchGuardPolicy,
  condition: LaunchGuardCondition,
): LaunchGuardInstruction;

/** Check the full state against the caller's trusted policy. */
export function decodeLaunchGuard(
  policy: LaunchGuardPolicy,
  guard: LaunchGuardAccount,
): LaunchGuardState;

/** Preflight only. Throws on malformed evidence or an unsatisfied condition. */
export function inspectLaunchGuard(
  policy: LaunchGuardPolicy,
  condition: LaunchGuardCondition,
  snapshot: LaunchGuardSnapshot,
): LaunchGuardInspection;

/** Verify one uncompiled assertion instruction against trusted conditions. Throws on mismatch. */
export function verifyLaunchGuardAssertion(
  policy: LaunchGuardPolicy,
  condition: LaunchGuardCondition,
  instruction: LaunchGuardInstruction,
): true;

/** Verify four uncompiled writes, the queue and its ML-DSA-44 approval. Does not prove execution. */
export function verifyLaunchGuardQueue(
  policy: LaunchGuardPolicy,
  withdrawal: LaunchGuardWithdrawal,
  instructions: readonly LaunchGuardInstruction[],
): true;
