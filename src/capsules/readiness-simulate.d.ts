export interface EdgenetSimulationOptions {
  /** Integer from 1 to 10. Defaults to 3 sequential samples. */
  samples?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export interface EdgenetSimulationSample {
  /** One-based sample number. */
  sample: number;
  ok: boolean;
  /** Local round trip including RPC response parsing. */
  latencyMs: number;
  slot: number | null;
  computeUnitsConsumed: number | null;
  /** Fixed local description. Never contains RPC logs. */
  error: string | null;
}

export interface EdgenetSimulationDistribution {
  n: number;
  median: number | null;
  p95: number | null;
  min: number | null;
  max: number | null;
}

export interface EdgenetSimulationReport {
  source: "edgenet-simulation";
  network: "edgenet";
  genesisHash: string;
  rpc: "https://edgenet.solana.com";
  transactionSignaturesRedacted: true;
  replaceRecentBlockhash: true;
  sigVerify: false;
  disclaimer: string;
  samples: number;
  succeeded: number;
  failed: number;
  /** Only successful simulations contribute to distributions. */
  latencyMs: EdgenetSimulationDistribution;
  computeUnitsConsumed: EdgenetSimulationDistribution;
  attempts: EdgenetSimulationSample[];
}

/**
 * Verifies all transaction signatures locally and removes them from a copy.
 * Sends that copy to the public Edgenet RPC for read-only simulation. Accounts,
 * instruction data and any signatures embedded in instructions remain visible.
 * The RPC replaces the blockhash and skips its transaction signature check.
 * A successful sample above the original signed v2 compute limit rejects
 * the entire benchmark. Unreported usage stays null.
 * Never signs or broadcasts. Uses current state and measures no finality.
 */
export function benchmarkEdgenet(
  wire: Uint8Array,
  options?: EdgenetSimulationOptions,
): Promise<EdgenetSimulationReport>;
