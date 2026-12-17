import type { CompletionSignature } from "@nearai/inference-sdk";
import type { ConfidentialRequest } from "./confidential.mjs";

export type NearDirectModel = "z-ai/glm-5.3-flash";

export interface NearDirectEvidence {
  readonly model: NearDirectModel;
  /** Unix milliseconds at local verification time. */
  readonly verifiedAt: number;
  readonly tls: "TLSv1.3";
  readonly group: "X25519MLKEM768";
  readonly spkiFingerprint: string;
  readonly composeHash: string;
  readonly signingPublicKey: string;
}

export interface NearDirectClient {
  readonly model: NearDirectModel;
  readonly remaining: number;
  /** A fresh, unauthenticated hardware and transport check. */
  verify(): Promise<NearDirectEvidence>;
  /** One request, no retry. May consume NEAR credits. */
  chat(
    input: ConfidentialRequest,
    signal?: AbortSignal,
  ): Promise<{
    readonly text: string;
    readonly finish: "stop" | "length";
    readonly evidence: NearDirectEvidence;
    /** NEAR worker signature over ciphertext digests. */
    readonly signature: CompletionSignature;
  }>;
}

export function createNearDirectClient(options: {
  /** 1 to 100 attempts. A failed attempt still counts. */
  maxCalls: number;
  /** NEAR Cloud credential. Required only for chat. */
  apiKey?: string;
}): NearDirectClient;
