/**
 * Node only. Save JSON in a new file in an existing, trusted local directory.
 * Requires POSIX no-follow opens, hard links and directory sync. Returns the
 * lowercase SHA-256 digest of the exact file bytes. Keep it separately.
 */
export declare function saveFinalityCheckpoint(
  path: string | URL,
  snapshot: unknown,
): Promise<string>;
/**
 * Check a separately trusted SHA-256 digest before parsing up to 64 MiB of JSON.
 * Revalidate the returned checkpoint with the observer before relying on it.
 */
export declare function loadFinalityCheckpoint(
  path: string | URL,
  expectedDigest: string,
): Promise<unknown>;
/** Read a stable regular file without parsing. Set a limit of at least one byte and at most 64 MiB. */
export declare function readEvidenceBytes(
  path: string | URL,
  maxBytes: number,
): Promise<Uint8Array>;
/** Read untrusted UTF-8 JSON in a regular local file. Size limit defaults to 64 MiB and may only be lowered. */
export declare function readFinalityJSON(
  path: string | URL,
  maxBytes?: number,
): Promise<unknown>;
