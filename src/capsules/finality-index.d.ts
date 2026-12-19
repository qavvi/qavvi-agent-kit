import type {
  FinalityBundle,
  FinalityObserver,
  FinalityTrust,
} from "./finality.js";

export type FinalityJournalHead = Readonly<{ count: number; digest: string }>;
export interface FinalityIndex extends Omit<FinalityObserver, "checkpoint"> {
  /** Retain the latest digest in independent rollback-protected storage. */
  head(): FinalityJournalHead;
  close(): void;
}
/** Node only. A new journal requires a new path. Recovery requires a separately
 * trusted anchor, authenticated epoch records and full signature replay. */
export function openFinalityIndex(options: {
  path: string;
  trust: FinalityTrust;
  epochs: FinalityBundle["epochs"];
  anchor?: string;
}): FinalityIndex;
