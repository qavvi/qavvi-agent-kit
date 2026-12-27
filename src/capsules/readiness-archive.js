// Solana Kit archives preserve integers as decimal strings. Reject anything
// that cannot round-trip through the readiness report's safe integer fields.
function exact(value) {
  if (typeof value === "string" && /^(0|[1-9][0-9]{0,15})$/.test(value))
    value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0))
    throw Error("Expected an exact nonnegative archive integer.");
  return value;
}

// Only for a private clone of a local record and a verified v1 or v2 wire.
// Neither version uses address lookup tables.
export function normalizeArchive(record, tx) {
  const meta = record?.meta;
  if (
    !meta ||
    Object.hasOwn(record, "error") ||
    (Object.hasOwn(record, "signature") &&
      record.signature !== tx.transactionId)
  )
    throw Error("Invalid transaction archive.");
  record.slot = exact(record.slot);
  meta.fee = exact(meta.fee);
  if (meta.computeUnitsConsumed != null)
    meta.computeUnitsConsumed = exact(meta.computeUnitsConsumed);
  for (const key of ["preBalances", "postBalances"]) {
    const values = meta[key];
    if (!Array.isArray(values) || values.length !== tx.accountKeys.length)
      throw Error("Wrong balance count.");
    meta[key] = Array.from(values, exact);
  }
}
