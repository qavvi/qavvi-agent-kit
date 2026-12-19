export type RehearsalStage =
  "network" | "funding" | "preflight" | "sending" | "confirming";
/** Requests test funds and sends one new ML-DSA-44 transfer between two fresh disposable addresses. */
export function rehearseEdgenetTransfer(options: {
  sendOnEdgenet: true;
  lamports: number;
  onStage?: (stage: RehearsalStage, transactionId?: string) => void;
}): Promise<{
  wire: Uint8Array;
  record: unknown;
  transactionId: string;
  faucetId: string;
  signMs: number;
  acceptedMs: number;
  observedMs: number;
}>;
