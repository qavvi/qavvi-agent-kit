import type {
  CompletionSignature,
  ModelAttestation,
} from "@nearai/inference-sdk";

export type ConfidentialModel =
  | "z-ai/glm-5.3-flash"
  | "Qwen/Qwen3.6-35B-A3B-FP8"
  | "Qwen/Qwen3-VL-30B-A3B-Instruct"
  | "Qwen/Qwen3.8-27B"
  | "deepseek-ai/DeepSeek-V4.1-Flash-1017"
  | "deepseek-ai/DeepSeek-V4.1-Flash-1214"
  | "Qwen/Qwen3.8-27B-abliterated"
  | "deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated"
  | "deepseek-ai/DeepSeek-V4.1-Flash-1214-abliterated";

export interface ConfidentialOptions {
  /** One exact route for the lifetime of the client. */
  readonly model: ConfidentialModel;
  /** 1 to 100 accepted chat attempts, including failed calls. */
  readonly maxCalls: number;
  /** Current user's Qavvi wallet session. Called only for an encrypted Moss completion. */
  readonly getMossAccessToken?: () => string | Promise<string>;
}
export interface HardwareCheck {
  readonly model: ConfidentialModel;
  /** Unix milliseconds. */
  readonly verifiedAt: number;
  readonly gateway: string;
  readonly workers: readonly string[];
}
export interface ConfidentialMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}
export interface ConfidentialRequest {
  readonly messages: readonly ConfidentialMessage[];
  readonly max_tokens?: number;
  readonly max_completion_tokens?: number;
  readonly temperature?: number;
  readonly top_p?: number;
  readonly n?: 1;
  readonly store?: false;
}
export interface ConfidentialReceipt {
  readonly format: "qavvi.gpu-receipt.v1";
  readonly signature: CompletionSignature;
  readonly attestations: readonly ModelAttestation[];
}
export interface ConfidentialReply {
  readonly text: string;
  readonly finish: "stop" | "length";
  readonly receipt: ConfidentialReceipt;
  readonly usage?: {
    readonly prompt_tokens: number;
    readonly completion_tokens: number;
    readonly total_tokens: number;
  };
}
export interface ConfidentialClient {
  readonly model: ConfidentialModel;
  readonly remaining: number;
  /** A fresh check with no prompt, inference, budget spend or reservation. */
  verify(): Promise<HardwareCheck>;
  /** Verify hardware, send one encrypted request and verify the reply. */
  chat(input: ConfidentialRequest): Promise<ConfidentialReply>;
}
export function createConfidentialClient(
  options: ConfidentialOptions,
): ConfidentialClient;
