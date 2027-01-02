const integerFields = new Set([
  "version",
  "slot",
  "transactionIndex",
  "fee",
  "computeUnitsConsumed",
  "loadedAccountsDataSize",
  "accountIndex",
  "decimals",
  "index",
  "programIdIndex",
  "stackHeight",
]);
const integerArrays = new Set(["preBalances", "postBalances", "accounts"]);
const transactionNumbers = { fields: integerFields, arrays: integerArrays };
// The benchmark also reports instruction failures. Preflight checks the fee.
const simulationNumbers = {
  fields: new Set(["slot", "unitsConsumed", "loadedAccountsDataSize", "fee", "Custom"]),
  arrays: new Set(["InstructionError"]),
};
const vectorIntegers = new Set(["minimumLeaf", "slot", "space"]);
const slotFields = new Set(["slot"]);

// Every unquoted colon in valid JSON introduces one member. Limit depth
// before running a reviver, then compare this count with the surviving keys.
function countMembers(text, maxStructure = Infinity) {
  let members = 0;
  let depth = 0;
  let structure = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ":") members++;
    else if (c === ",") structure++;
    else if (c === "{" || c === "[") {
      structure++;
      if (++depth > 32) throw Error();
    } else if (c === "}" || c === "]") depth--;
  }
  if (structure > maxStructure) throw Error();
  return members;
}

export function checkResult(record, transactionId) {
  if (
    !record ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    ["jsonrpc", "result", "error"].some((key) => Object.hasOwn(record, key))
  )
    throw Error("Expected one transaction result without an RPC envelope.");
  if (transactionId !== undefined) {
    for (const key of ["signature", "transactionId"])
      if (Object.hasOwn(record, key) && record[key] !== transactionId)
        throw Error("Transaction ID label mismatch.");
  }
}

// Use the view's actual size even for a Buffer slice or an overridden length.
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(
  typedArray,
  "byteLength",
).get;
const viewType = Object.getOwnPropertyDescriptor(
  typedArray,
  Symbol.toStringTag,
).get;

function boundedBytes(bytes, limit) {
  if (viewType.call(bytes) !== "Uint8Array") throw Error();
  const size = byteLength.call(bytes);
  if (!size || size > limit) throw Error();
  return bytes;
}

// Keep one private copy for callers that both verify and hash a view.
export function copyArchiveBytes(bytes, limit) {
  return new Uint8Array(boundedBytes(bytes, limit));
}

function decodeUniqueJson(
  bytes,
  limit,
  { fields, arrays, maxStructure, ignoreBOM = false } = {},
) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM }).decode(
    boundedBytes(bytes, limit),
  );
  let members = countMembers(text, maxStructure);
  const inexactArrays = new WeakSet();
  const record = JSON.parse(text, function (key, value, context) {
    if (value && typeof value === "object" && !Array.isArray(value))
      members -= Object.keys(value).length;
    // Compare the original token before a fraction can round to an integer.
    // UI amounts may be fractional. Their raw amounts are decimal strings.
    if (fields && typeof value === "number") {
      if (!Number.isFinite(value)) throw Error();
      if (
        !Number.isSafeInteger(value) ||
        value < 0 ||
        context?.source !== String(value)
      ) {
        if (fields.has(key)) throw Error();
        // Array elements are visited before the array's name is available.
        if (arrays && Array.isArray(this)) inexactArrays.add(this);
      }
    }
    if (arrays?.has(key) && inexactArrays.has(value)) throw Error();
    return value;
  });
  // Duplicate keys collapse during JSON.parse, including escaped aliases.
  if (members !== 0) throw Error();
  return record;
}

// The runner records fractional timings alongside integer execution data.
// Keep the file reader's BOM rejection and bound work before the reviver.
export const benchmarkByteLimit = 8 * 1024 * 1024;
const benchmarkIntegers = new Set([
  ...integerFields,
  "blockTime",
  "costUnits",
  "pairs",
  "pair",
  "order",
  "lamports",
  "transferLamports",
  "faucetLamports",
  "feeLamports",
  "pollMs",
  "timeoutMs",
  "minSpacingMs",
  "warmupIterations",
  "wireBytes",
  "base64Bytes",
  "messageBytes",
  "signatureBytes",
  "feature-set",
]);
export function decodeBenchmarkJson(bytes) {
  try {
    return decodeUniqueJson(bytes, benchmarkByteLimit, {
      fields: benchmarkIntegers,
      arrays: integerArrays,
      maxStructure: 262_144,
      ignoreBOM: true,
    });
  } catch {
    throw Error("Invalid benchmark JSON.");
  }
}

// The archived transaction, signature status and signatures-only block use
// the same numeric fields as the live transaction reader, including slots.
export function decodePublicRecord(bytes) {
  return decodeUniqueJson(bytes, 5 * 1024 * 1024, {
    ...transactionNumbers,
    maxStructure: 70_000,
  });
}

// Check the entire response before an ordinary parse can discard a repeated
// id or result. Each transport still checks its own request ID and errors.
export function decodeRpcJson(method, bytes) {
  try {
    if (method === "getTransaction")
      return decodeUniqueJson(bytes, 32 * 1024, transactionNumbers);
    if (method === "simulateTransaction")
      return decodeUniqueJson(bytes, 64 * 1024, simulationNumbers);
    if (method === "getGenesisHash") return decodeUniqueJson(bytes, 32 * 1024);
    if (method === "getSignatureStatuses")
      return decodeUniqueJson(bytes, 32 * 1024, { fields: slotFields });
    if (method === "getBlock") {
      // At least 64 characters per signature plus quotes and a comma.
      // Fewer than 63,000 fit. Bound containers and commas before a dense
      // array of tiny values can force millions of reviver calls instead.
      return decodeUniqueJson(bytes, 4 * 1024 * 1024, {
        fields: slotFields,
        maxStructure: 65536,
      });
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw Error("Invalid Solana RPC response JSON.");
  }
}

// Keys and prior state can be arrays. A checkpoint can be an RPC response.
// Only check the numbers used by Vector. An unused rentEpoch can be u64::MAX.
export function decodeVectorInput(bytes) {
  try {
    return decodeUniqueJson(bytes, 64 * 1024, { fields: vectorIntegers });
  } catch {
    throw Error("Invalid Vector input JSON.");
  }
}

export function decodeRecordJson(
  bytes,
  { wireOnly = false, allowMissing = false } = {},
) {
  try {
    const record = decodeUniqueJson(
      bytes,
      512 * 1024,
      wireOnly ? undefined : transactionNumbers,
    );
    if (wireOnly) return { transaction: ownField(record, "transaction") };
    // A saved null result has a distinct "history unavailable" exit status.
    if (allowMissing && record === null) return null;
    checkResult(record);
    return record;
  } catch {
    // A native JSON error may contain private file contents.
    throw Error("Invalid transaction record JSON.");
  }
}

// JSON objects and structured clones can still inherit host defaults. Never
// let a missing field or sparse array element become part of a replay.
export function ownField(object, key) {
  return object != null && Object.hasOwn(object, key) ? object[key] : undefined;
}

export function denseArray(values, length) {
  if (!Array.isArray(values) || values.length !== length) return false;
  for (let i = 0; i < length; i++) if (!Object.hasOwn(values, i)) return false;
  return true;
}

// Preserve zero. Missing and null RPC positions stay unknown.
export function checkedTransactionIndex(record, allowDecimal) {
  if (!Object.hasOwn(record, "transactionIndex")) return;
  const value = record.transactionIndex;
  if (value === null) return;
  if (!allowDecimal && typeof value !== "number")
    throw Error("Invalid transaction index.");
  return exact(value);
}

// This RPC field counts bytes, independently of compute units. Solana Kit
// exposes a number even in archives that store bigint fields as strings.
export function checkLoadedAccountsDataSize(meta, config) {
  if (meta == null || !Object.hasOwn(meta, "loadedAccountsDataSize")) return null;
  const bytes = meta.loadedAccountsDataSize;
  if (bytes === null) return null;
  if (!Number.isInteger(bytes) || bytes < 0 || bytes > 0xffff_ffff || Object.is(bytes, -0))
    throw Error("Invalid loaded account data size.");
  // The mask distinguishes an explicit zero from an omitted request.
  if ((config?.mask & 8) && bytes > config.loadedAccountsDataSizeLimit)
    throw Error("Reported loaded account data exceeds the signed byte limit.");
  return bytes;
}

// Solana reports execution in meta.err. An additional error field is
// ambiguous even when its value is null. A supplied byte count must
// survive cloning as plain data. Never echo provider diagnostics.
function checkMetaFields(meta) {
  if (meta == null) return;
  const size = Object.getOwnPropertyDescriptor(meta, "loadedAccountsDataSize");
  if (Object.hasOwn(meta, "error") ||
      (size && (!size.enumerable || !Object.hasOwn(size, "value"))))
    throw Error("Invalid transaction metadata.");
}

export function cloneExecutionRecord(input) {
  // structuredClone drops non-enumerable fields. Check a supplied data
  // property before cloning, without calling a metadata getter twice.
  if (input != null)
    checkMetaFields(Object.getOwnPropertyDescriptor(input, "meta")?.value);
  return structuredClone(input);
}

// Project just the two levels used by execution checks before normalizing
// numbers. Keep the original record intact for callers of the RPC reader.
export function executionRecord(input, tx, allowDecimalIndex) {
  checkResult(input, tx.transactionId);
  const record = { __proto__: null, ...input };
  const index = checkedTransactionIndex(
    record,
    // Kit v1 archives can contain decimal strings. A fixed numeric RPC
    // profile can opt out without changing how stored archives replay.
    allowDecimalIndex ?? record.version === 1,
  );
  if (index !== undefined) record.transactionIndex = index;
  const { meta } = record;
  if (!meta || typeof meta !== "object" || Array.isArray(meta))
    throw Error("Invalid transaction archive.");
  checkMetaFields(meta);
  record.meta = { __proto__: null, ...meta };
  checkLoadedAccountsDataSize(
    record.meta,
    record.meta.err === null ? ownField(tx, "config") : undefined,
  );
  return record;
}

// Solana Kit archives preserve integers as decimal strings. Reject anything
// that cannot round-trip through the readiness report's safe integer fields.
function exact(value) {
  if (typeof value === "string" && /^(0|[1-9][0-9]{0,15})$/.test(value))
    value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0))
    throw Error("Expected an exact nonnegative archive integer.");
  return value;
}

// Only for a local record and a verified v1 or v2 wire. Neither version
// uses address lookup tables. Check for missing inputs before conversion.
export function normalizeArchive(input, tx) {
  const record = executionRecord(input, tx, true);
  const { meta } = record;
  record.slot = exact(record.slot);
  meta.fee = exact(meta.fee);
  if (meta.computeUnitsConsumed != null)
    meta.computeUnitsConsumed = exact(meta.computeUnitsConsumed);
  for (const key of ["preBalances", "postBalances"]) {
    const values = meta[key];
    if (!denseArray(values, tx.accountKeys.length))
      throw Error("Wrong balance count.");
    meta[key] = Array.from(values, exact);
  }
  return record;
}
