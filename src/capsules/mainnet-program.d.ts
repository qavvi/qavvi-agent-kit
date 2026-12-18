export type MainnetProgramObservation = {
  readonly role: "devnet-vector" | "published-vector" | "ml-dsa-44-verifier";
  readonly address: string;
} & (
  | { readonly status: "missing" | "not-executable" | "unsupported-loader" }
  | {
      readonly status: "unverified";
      readonly programData: string;
      readonly deploymentSlot: number;
      readonly upgradeAuthority: string | null;
      /** ProgramData allocation excluding loader metadata, including padding. */
      readonly codeBytes: number;
      /** Lowercase SHA-256 hex digest over exactly codeBytes bytes. */
      readonly codeSha256: string;
    }
);

export interface MainnetProgramInspection {
  readonly network: "mainnet-beta";
  readonly genesisHash: string;
  readonly slot: number;
  readonly verified: false;
  readonly transactionV1: {
    readonly address: string;
    readonly active: boolean;
    readonly activationSlot: number | null;
  };
  readonly programs: readonly MainnetProgramObservation[];
}

/** Observe known Vector addresses at one finalized slot. Never approves a deployment. */
export function inspectMainnetProgram(options?: {
  readonly fetch?: typeof fetch;
}): Promise<MainnetProgramInspection>;
