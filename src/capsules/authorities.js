// Read public authority fields from a single finalized RPC observation.
// The same decoder is used for both network reads and offline comparisons.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { genesis, mainnetGenesis } from "./devnet-rpc.js";
import { address, fields, pda } from "./wire.js";

export const authorityMainnet = mainnetGenesis;
export const authorityDevnet = genesis;
export const maxAuthoritySnapshotBytes = 4 * 1024 * 1024;

const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const maxTokenBytes = 128 * 1024;
// Leave space for encoding overhead, the Program record and the RPC envelope.
const maxProgramDataBytes = 3 * 1024 * 1024 - 8192;
const programHeader = 45;
const maxExtensions = 64;
const invalid = "Invalid authority snapshot.";
const invalidTlv = "Invalid Token-2022 mint extension.";

function check(ok, message = invalid) {
  if (!ok) throw Error(message);
}

function digest(bytes) {
  return bytesToHex(sha256(bytes));
}

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function key(bytes, offset, nullable = false) {
  const raw = bytes.subarray(offset, offset + 32);
  check(raw.length === 32);
  return nullable && raw.every((x) => x === 0) ? null : bs58.encode(raw);
}

function slotOk(slot) {
  return Number.isSafeInteger(slot) && slot > 0;
}

function pins(input, live = false, batch = false) {
  check(
    input && typeof input === "object",
    "Expected independently supplied authority pins.",
  );
  const {
    address: single,
    addresses,
    genesisHash = authorityMainnet,
    minContextSlot,
    rpc,
  } = fields(input, [
    batch ? "addresses" : "address",
    ...["genesisHash", "minContextSlot"].filter((k) => Object.hasOwn(input, k)),
    ...(live ? ["rpc"] : []),
  ]);
  check(
    minContextSlot === undefined || slotOk(minContextSlot),
    "Invalid minimum slot.",
  );
  if (live)
    check(typeof rpc === "function", "Expected a read-only RPC adapter.");
  if (batch)
    check(
      Array.isArray(addresses) &&
        addresses.length >= 1 &&
        addresses.length <= 10,
      "Expected 1 to 10 public accounts.",
    );
  const targets = batch
    ? Array.from({ length: addresses.length }, (_, i) =>
        address(Object.getOwnPropertyDescriptor(addresses, i)?.value),
      )
    : [address(single)];
  return {
    address: targets[0],
    addresses: [...new Set(targets)],
    genesisHash: address(genesisHash),
    minContextSlot,
    rpc,
  };
}

function tuple(data) {
  check(
    Array.isArray(data) &&
      data.length === 2 &&
      Reflect.ownKeys(data).length === 3,
  );
  const text = Object.getOwnPropertyDescriptor(data, "0")?.value;
  const encoding = Object.getOwnPropertyDescriptor(data, "1")?.value;
  check(
    typeof text === "string" && encoding === "base64",
    "Expected base64 account data.",
  );
  return [text, encoding];
}

function unpack(account, max, executable) {
  check(account.executable === executable, "Unexpected executable flag.");
  const { space } = account;
  check(
    Number.isSafeInteger(space) && space > 0 && space <= max,
    "Unsupported account size.",
  );
  const [text] = tuple(account.data);
  check(text.length === Math.ceil(space / 3) * 4, "Incomplete account data.");
  let binary;
  try {
    binary = atob(text);
  } catch {
    throw Error("Invalid base64 account data.");
  }
  check(
    binary.length === space && btoa(binary) === text,
    "Non-canonical account data.",
  );
  const bytes = new Uint8Array(space);
  for (let i = 0; i < space; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function programDataAddress(id) {
  return pda([bs58.decode(id)], loader);
}

function program(report, account, data) {
  const pointer = unpack(account, 36, true);
  const programData = programDataAddress(report.address);
  check(
    pointer.length === 36 &&
      view(pointer).getUint32(0, true) === 2 &&
      key(pointer, 4) === programData,
    "Mismatched program data address.",
  );
  check(data?.owner === loader, "Missing or invalid ProgramData account.");
  const bytes = unpack(data, maxProgramDataBytes, false);
  const header = view(bytes);
  check(
    bytes.length >= programHeader + 64 &&
      header.getUint32(0, true) === 3 &&
      bytes[12] <= 1,
    "Invalid ProgramData header.",
  );
  const deployedSlot = Number(header.getBigUint64(4, true));
  check(deployedSlot <= report.slot, "Deployment after observation slot.");
  if (deployedSlot === report.slot)
    report.warnings.push(
      "This deployment was recorded in the observation slot. Read a later slot before relying on activation.",
    );
  report.authorities.push({
    role: "Upgrade",
    address: bytes[12] ? key(bytes, 13) : null,
  });
  // Check the ELF marker and class only. This is an allocation fingerprint,
  // neither a loader simulation nor proof the bytes match source code.
  const code = bytes.subarray(programHeader);
  check(
    view(code).getUint32(0) === 0x7f454c46 &&
      code[4] === 2 &&
      code[5] === 1 &&
      code[6] === 1,
    "Expected a Solana program ELF.",
  );
  return {
    ...report,
    kind: "program",
    programData,
    deployedSlot,
    codeBytes: code.length,
    codeSha256: digest(code),
  };
}

function multisig(report, bytes) {
  const [threshold, count, initialized] = bytes;
  check(
    initialized === 1 &&
      threshold >= 1 &&
      threshold <= 11 &&
      count >= 1 &&
      count <= 11,
    "Invalid SPL multisig.",
  );
  const members = Array.from({ length: count }, (_, i) =>
    key(bytes, 3 + 32 * i),
  );
  if (new Set(members).size !== members.length)
    report.warnings.push(
      "This multisig lists a signer more than once. The threshold counts signer positions.",
    );
  if (threshold > count)
    report.warnings.push(
      "The configured threshold exceeds the number of signer positions.",
    );
  return { ...report, kind: "multisig", threshold, members };
}

// The SPL Mint base uses a four-byte COption tag. Revocation can leave stale
// bytes in the body. Token-2022 extension fields instead use nullable keys.
function baseAuthority(bytes, offset) {
  const tag = view(bytes).getUint32(offset, true);
  check(tag <= 1, "Invalid mint authority option.");
  return tag ? key(bytes, offset + 4) : null;
}

// Bound and validate Borsh strings without exposing untrusted text or
// dereferencing metadata URIs. Only the update authority is reported.
function metadata(bytes, address) {
  check(
    bytes.length >= 80 && key(bytes, 32) === address,
    "Invalid token metadata mint.",
  );
  const fields = view(bytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pos = 64;
  function count() {
    check(pos + 4 <= bytes.length, invalidTlv);
    const size = fields.getUint32(pos, true);
    pos += 4;
    return size;
  }
  function string() {
    const size = count();
    check(pos + size <= bytes.length, invalidTlv);
    decoder.decode(bytes.subarray(pos, pos + size));
    pos += size;
  }
  string(); // name
  string(); // symbol
  string(); // URI
  const pairs = count();
  check(pairs <= (bytes.length - pos) / 8, invalidTlv);
  for (let i = 0; i < pairs; i++) {
    string();
    string();
  }
  check(pos === bytes.length, invalidTlv);
}

// Token-2022 ExtensionType. For these mint extensions, nullable signing
// authorities always start at offset zero. Pointers follow the authority.
// The referenced accounts are not themselves verified by this decoder.
const mintExtensions = new Map([
  [1, ["TransferFeeConfig", 108, "Transfer fee"]],
  [3, ["MintCloseAuthority", 32, "Close mint"]],
  [4, ["ConfidentialTransferMint", 65, "Confidential transfer"]],
  [6, ["DefaultAccountState", 1]],
  [9, ["NonTransferable", 0]],
  [10, ["InterestBearingConfig", 52, "Interest rate"]],
  [12, ["PermanentDelegate", 32, "Permanent delegate"]],
  [14, ["TransferHook", 64, "Transfer hook", "Transfer hook program"]],
  [16, ["ConfidentialTransferFeeConfig", 129, "Confidential fee"]],
  [18, ["MetadataPointer", 64, "Metadata pointer", "Metadata address"]],
  [19, ["TokenMetadata", null, "Update metadata"]],
  [20, ["GroupPointer", 64, "Group pointer", "Group address"]],
  [21, ["TokenGroup", 80, "Update group"]],
  [
    22,
    ["GroupMemberPointer", 64, "Group member pointer", "Group member address"],
  ],
  [23, ["TokenGroupMember", 72]],
  [24, ["ConfidentialMintBurn", 196]],
  [25, ["ScaledUiAmount", 56, "UI multiplier"]],
  [26, ["Pausable", 33, "Pause"]],
  [28, ["PermissionedBurn", 32, "Approve burns"]],
]);
const accountOnly = new Set([2, 5, 7, 8, 11, 13, 15, 17, 27]);

function extension(report, type, bytes) {
  check(!accountOnly.has(type), "Token account extension on a mint.");
  const schema = mintExtensions.get(type);
  if (!schema) {
    report.complete = false;
    report.extensions.push("Unknown(" + type + ")");
    report.opaqueExtensions.push({ type, sha256: digest(bytes) });
    report.warnings.push(
      "Token-2022 extension " + type + " has unknown authority fields.",
    );
    return;
  }
  const [name, size, role, target] = schema;
  check(size === null || bytes.length === size, invalidTlv);
  report.extensions.push(name);
  if (role) report.authorities.push({ role, address: key(bytes, 0, true) });
  if (target)
    report.references.push({ role: target, address: key(bytes, 32, true) });
  switch (type) {
    case 1:
      report.authorities.push({
        role: "Withdraw withheld fees",
        address: key(bytes, 32, true),
      });
      break;
    case 6:
      check(bytes[0] === 1 || bytes[0] === 2, invalidTlv);
      break;
    case 19:
      metadata(bytes, report.address);
      break;
    case 21:
      check(key(bytes, 32) === report.address, "Invalid token group mint.");
      break;
    case 23:
      check(key(bytes, 0) === report.address, "Invalid group member mint.");
      report.references.push({ role: "Parent group", address: key(bytes, 32) });
      break;
    case 24:
      report.warnings.push(
        "Confidential balances are outside the public supply field.",
      );
      break;
  }
}

function extensions(report, bytes) {
  check(
    bytes.length >= 166 &&
      bytes[165] === 1 &&
      bytes.subarray(82, 165).every((x) => x === 0),
    "Expected a Token-2022 mint.",
  );
  const data = view(bytes);
  const seen = new Set();
  let pos = 166;
  while (pos < bytes.length) {
    if (pos + 2 > bytes.length || data.getUint16(pos, true) === 0) {
      check(
        bytes.subarray(pos).every((x) => x === 0),
        "Unexpected bytes after Token-2022 padding.",
      );
      break;
    }
    check(pos + 4 <= bytes.length, invalidTlv);
    const type = data.getUint16(pos, true);
    const size = data.getUint16(pos + 2, true);
    check(
      !seen.has(type) && seen.size < maxExtensions,
      "Too many or repeated mint extensions.",
    );
    seen.add(type);
    pos += 4;
    check(pos + size <= bytes.length, invalidTlv);
    extension(report, type, bytes.subarray(pos, pos + size));
    pos += size;
  }
}

function mint(report, bytes) {
  check(
    bytes.length === 82 || (report.owner === token2022 && bytes.length >= 166),
    "Expected a mint or SPL multisig, not a token account.",
  );
  check(bytes[45] === 1, "Uninitialized mint.");
  report.authorities.push(
    { role: "Mint", address: baseAuthority(bytes, 0) },
    { role: "Freeze", address: baseAuthority(bytes, 46) },
  );
  if (bytes.length !== 82) extensions(report, bytes);
  return {
    ...report,
    kind: "mint",
    supply: view(bytes).getBigUint64(36, true).toString(),
    decimals: bytes[44],
  };
}

const accountFields = ["owner", "executable", "space", "data"];

function inspect(input, expected) {
  const snapshot = fields(input, [
    "version",
    "address",
    "genesisHash",
    "slot",
    "account",
    "programData",
  ]);
  check(snapshot.version === 1, "Unsupported authority snapshot version.");
  check(snapshot.genesisHash === expected.genesisHash, "Wrong Solana genesis.");
  check(snapshot.address === expected.address, "Wrong Solana address.");
  check(
    slotOk(snapshot.slot) && snapshot.slot >= (expected.minContextSlot ?? 1),
    "Invalid or stale authority slot.",
  );
  const account = fields(snapshot.account, accountFields);
  const report = {
    address: snapshot.address,
    genesisHash: snapshot.genesisHash,
    slot: snapshot.slot,
    owner: account.owner,
    authorities: [],
    references: [],
    extensions: [],
    opaqueExtensions: [],
    complete: true,
    warnings: [],
    consensusVerified: false,
  };
  if (account.owner === loader) {
    check(snapshot.programData !== null, "Missing ProgramData.");
    return program(
      report,
      account,
      fields(snapshot.programData, accountFields),
    );
  }
  check(
    account.owner === token || account.owner === token2022,
    "Expected an upgradeable program, token mint or SPL multisig.",
  );
  check(
    snapshot.programData === null,
    "Unexpected ProgramData on a token record.",
  );
  const bytes = unpack(account, maxTokenBytes, false);
  return bytes.length === 355 ? multisig(report, bytes) : mint(report, bytes);
}

export function inspectAuthorities(snapshot, options) {
  return inspect(snapshot, pins(options));
}

// Use a freshly decoded report. This is a projection, not a snapshot parser.
export function authorityInventory(report) {
  const map = new Map([
    ["kind", report.kind],
    ["owner", report.owner],
  ]);
  for (const { role, address } of [...report.authorities, ...report.references])
    map.set(role, address);
  for (const name of report.extensions) map.set("Extension " + name, "present");
  for (const { type, sha256 } of report.opaqueExtensions)
    map.set("Unknown extension " + type + " SHA-256", sha256);
  if (report.kind === "program")
    for (const name of [
      "programData",
      "deployedSlot",
      "codeBytes",
      "codeSha256",
    ])
      map.set(name, String(report[name]));
  if (report.kind === "mint") map.set("decimals", String(report.decimals));
  if (report.kind === "multisig") {
    map.set("threshold", String(report.threshold));
    report.members.forEach((address, i) =>
      map.set("Signer " + (i + 1), address),
    );
  }
  return map;
}

export function diffAuthorities(before, after, options) {
  const expected = pins(options);
  const previous = inspect(before, { ...expected, minContextSlot: undefined });
  const current = inspect(after, expected);
  check(current.slot >= previous.slot, "Cannot compare against an older slot.");
  const a = authorityInventory(previous);
  const b = authorityInventory(current);
  const changes = [];
  for (const field of new Set([...a.keys(), ...b.keys()])) {
    const before = a.get(field) ?? null;
    const after = b.get(field) ?? null;
    const beforePresent = a.has(field);
    const afterPresent = b.has(field);
    if (before !== after || beforePresent !== afterPresent)
      changes.push({ field, before, after, beforePresent, afterPresent });
  }
  return {
    beforeSlot: previous.slot,
    afterSlot: current.slot,
    complete: previous.complete && current.complete,
    changed: changes.length !== 0,
    changes,
    supplyChanged:
      previous.kind === "mint" &&
      current.kind === "mint" &&
      previous.supply !== current.supply,
  };
}

// Discard balances and unrelated provider metadata before returning a file.
// Copy the tuple so a custom adapter cannot mutate the snapshot later.
function rawAccount(value) {
  check(value && typeof value === "object", "Solana account not found.");
  return {
    owner: value.owner,
    executable: value.executable,
    space: value.space,
    data: tuple(value.data),
  };
}

const tooLarge = "Solana account response exceeds 4 MiB. Try fewer accounts.";

async function observe({ addresses, genesisHash, minContextSlot, rpc }) {
  // Calculate every possible ProgramData PDA up front. Owner discovery must
  // never trigger a second account read from a different bank.
  const pdas = addresses.map(programDataAddress);
  const keys = [...new Set([...addresses, ...pdas])];
  check(
    (await rpc("getGenesisHash", [])) === genesisHash,
    "Wrong Solana genesis.",
  );
  const response = await rpc("getMultipleAccounts", [
    [...keys],
    {
      commitment: "finalized",
      encoding: "base64",
      ...(minContextSlot === undefined ? {} : { minContextSlot }),
    },
  ]);
  const records = response?.value;
  const slot = response?.context?.slot;
  check(
    Array.isArray(records) && records.length === keys.length,
    "Incomplete Solana account observation.",
  );
  let remaining = maxAuthoritySnapshotBytes;
  for (const row of records) {
    if (row === null) continue;
    remaining -= tuple(row?.data)[0].length;
    check(remaining >= 0, tooLarge);
  }
  return addresses.map((address, index) => {
    const account = rawAccount(records[index]);
    const snapshot = {
      version: 1,
      address,
      genesisHash,
      slot,
      account,
      programData:
        account.owner === loader
          ? rawAccount(records[keys.indexOf(pdas[index])])
          : null,
    };
    return {
      snapshot,
      report: inspect(snapshot, { address, genesisHash, minContextSlot }),
    };
  });
}

export async function readAuthorities(options) {
  const [result] = await observe(pins(options, true));
  return result;
}

export async function readAuthorityBatch(options) {
  return observe(pins(options, true, true));
}

const rpcFailure = "Could not read Solana account data from this RPC endpoint.";

async function rpcResult(response, id, limit, signal) {
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    Number(response.headers.get("content-length")) > limit
  ) {
    await response.body?.cancel().catch(() => {});
    if (
      response.status === 413 ||
      Number(response.headers.get("content-length")) > limit
    )
      throw Error(tooLarge);
    throw Error(rpcFailure);
  }
  const reader = response.body.getReader();
  const out = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      signal.throwIfAborted();
      check(
        value instanceof Uint8Array && value.length <= limit - length,
        tooLarge,
      );
      out.set(value, length);
      length += value.length;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const json = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(out.subarray(0, length)),
  );
  check(
    json?.jsonrpc === "2.0" &&
      json.id === id &&
      Object.hasOwn(json, "result") &&
      !Object.hasOwn(json, "error"),
    rpcFailure,
  );
  return json.result;
}

export function authorityRpc(
  fetcher = globalThis.fetch,
  endpoint = "https://api.mainnet-beta.solana.com",
  signal,
) {
  const error = "Expected an HTTPS Solana RPC URL.";
  check(typeof fetcher === "function", "Expected a fetch implementation.");
  check(
    typeof endpoint === "string" &&
      endpoint.length <= 4096 &&
      URL.canParse(endpoint),
    error,
  );
  const url = new URL(endpoint);
  check(
    url.protocol === "https:" && !url.username && !url.password && !url.hash,
    error,
  );
  return async (method, params) => {
    check(
      method === "getGenesisHash" || method === "getMultipleAccounts",
      "Unsupported authority RPC method.",
    );
    const id = crypto.randomUUID();
    const timeout = AbortSignal.timeout(12_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      requestSignal.throwIfAborted();
      const response = await fetcher(url.href, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: requestSignal,
      });
      return await rpcResult(
        response,
        id,
        method === "getGenesisHash" ? 16 * 1024 : maxAuthoritySnapshotBytes,
        requestSignal,
      );
    } catch (cause) {
      // Never include RPC URLs, provider-supplied text or credentials in errors.
      if (signal?.aborted) throw Error("Authority lookup canceled.");
      if (timeout.aborted) throw Error("Authority RPC timed out.");
      if (cause?.message === tooLarge) throw Error(tooLarge);
      throw Error(rpcFailure);
    }
  };
}
