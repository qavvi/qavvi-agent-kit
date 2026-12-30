// Offline, read-only support for the Solana challenge deployment of Vector.
// Reject unknown layouts. Only pinned prior state can bind a signature to instructions.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { falcon512 } from "@noble/post-quantum/falcon.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { Signature, VerifyingKey } from "@blueshift-gg/solana-xmss";
import { inspectReadiness } from "./readiness-inspect.js";
import { signedBytesFromRecord } from "./readiness-execution.js";
import { computeReport } from "./vector-compute.js";
import { address, amount, fields, findPda, pda } from "./wire.js";

const vector = "DbtwJUKgyCDmYds6k1137Pq28hX9g12LtfCWLkDHAzib";
const sysvar = "Sysvar1nstructions1111111111111111111111111";
const system = "11111111111111111111111111111111";
const verifiers = new Map([
  ["BaBGKiGZxNxfSfeRTFHyYWh15m11bqEj4Dj6eRhhFqfU", ["Falcon-512", 897, 666]],
  ["6LoEpAAt7gL7o3QznFTBeCSAhMLWWhUShPsfvy1QjhFh", ["ML-DSA-44", 1312, 2420]],
  ["8g1iFffdk1rijdWT6dCTbnAdzB3FSc3bzeLAiUKcTrEp", ["XMSS", 41, 1037]],
]);
const prefix = new TextEncoder().encode("vector:");
const decode = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const b64 = (data) => btoa(String.fromCharCode(...data));
const u16 = (n) => Uint8Array.of(n, n >> 8);
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
function check(value, reason = "Unsupported Vector authorization layout.") {
  if (!value) throw Error(reason);
}

function wrapped(ix, members) {
  const { data, accounts } = ix;
  const count = members.length;
  check(data[0] === 1 && data[1] === count && accounts[0] === sysvar);
  const authorities = members.map((member, i) => {
    const flag = data[2 + i];
    check((flag === 0 || flag === 1) && accounts[1 + i] === member.vector);
    return flag === 1 ? member.wallet : member.vector;
  });
  let a = 1 + count,
    d = 3 + count;
  const instructions = [];
  for (let i = 0; i < data[2 + count]; i++) {
    check(d + 3 <= data.length);
    const n = data[d],
      length = data[d + 1] + 256 * data[d + 2];
    d += 3;
    check(n <= 64 && a + n + 1 <= accounts.length && d + length <= data.length);
    const programId = accounts[a++];
    instructions.push({
      programId,
      accounts: accounts.slice(a, a + n),
      dataBase64: b64(data.slice(d, d + length)),
    });
    a += n;
    d += length;
  }
  check(instructions.length && a === accounts.length && d === data.length);
  check(
    authorities.every((auth) =>
      instructions.some((ix) => ix.accounts.includes(auth)),
    ),
    "Unused Vector authority.",
  );
  return { authorities, instructions };
}

function parse(wire) {
  const tx = inspectReadiness(wire);
  check(
    tx.version === 1 && tx.signers.length === 1,
    "Expected a v1 transaction with one fee payer.",
  );
  const ixs = tx.instructions.map((ix) => ({
    ...ix,
    accounts: ix.accountIndices.map((i) => tx.accountKeys[i]),
    data: decode(ix.dataBase64),
  }));
  const advances = ixs.filter(
    (ix) => ix.programId === vector && ix.data[0] === 0,
  );
  check(advances.length === 1);
  const advance = advances[0],
    index = ixs.indexOf(advance);
  const pass = ixs[index + 1];
  check(
    advance.data.length === 9 &&
      advance.accounts.at(-1) === sysvar &&
      pass?.programId === vector,
  );
  const ids = advance.accounts.slice(0, -1);
  const first = index - ids.length;
  check(
    first >= 0 &&
      ids.length >= 1 &&
      ids.length <= 16 &&
      new Set(ids).size === ids.length,
  );
  check(ixs.filter((ix) => verifiers.has(ix.programId)).length === ids.length);
  check(
    ixs.filter((ix) => ix.programId === vector && ix.data[0] === 1).length ===
      1,
  );
  check(!ixs.slice(0, first).some((ix) => ix.programId === vector));
  const members = ids.map((id, i) => {
    const verify = ixs[first + i];
    const spec = verifiers.get(verify.programId);
    check(spec && verify.accounts.length === 2 && verify.accounts[0] === id);
    check(
      id !== tx.feePayer &&
        tx.writableAccountIndices.includes(advance.accountIndices[i]),
    );
    const [scheme, publicBytes, sigBytes] = spec;
    const changing = scheme === "XMSS";
    check(
      verify.data.length === 1 + (changing ? 45 : 0) + sigBytes &&
        verify.data[0] === Number(changing),
    );
    return {
      vector: id,
      wallet: pda([bs58.decode(id)], vector),
      scheme,
      publicBytes,
      message: verify.accounts[1],
      header: verify.data.slice(0, -sigBytes),
      signature: verify.data.slice(-sigBytes),
    };
  });
  const message = members[0].message;
  check(
    members.every((m) => m.message === message) &&
      message !== system &&
      message !== tx.feePayer &&
      !ids.includes(message),
    "Expected one Vector message.",
  );
  const { authorities, instructions } = wrapped(pass, members);
  const changes = instructions.filter((ix) => ix.programId === vector);
  let migration = null;
  const tail = ixs.slice(index + 2);
  if (changes.length) {
    const change = changes[0],
      data = decode(change.dataBase64);
    const [payer, id, sys, program] = change.accounts;
    const next = verifiers.get(program);
    check(
      members.length === 1 &&
        instructions.length === 1 &&
        first === 0 &&
        next?.[0] === "ML-DSA-44" &&
        members[0].scheme !== "ML-DSA-44" &&
        change.accounts.length === 4 &&
        payer === tx.feePayer &&
        sys === system &&
        id === members[0].vector &&
        authorities[0] === id &&
        data[0] === 7 &&
        data.length === 1 + next[1] &&
        tail.length === 2 &&
        tail.every(
          (ix) =>
            ix.programId === vector &&
            same(ix.accounts, change.accounts) &&
            same(ix.data, [2]),
        ),
    );
    migration = {
      vector: id,
      wallet: members[0].wallet,
      from: members[0].scheme,
      to: next[0],
      publicKeyBase64: b64(data.slice(1)),
    };
  } else {
    check(
      tail.length === 0 && members.every((m, i) => m.wallet === authorities[i]),
    );
  }
  const report = {
    transactionId: tx.transactionId,
    feePayer: tx.feePayer,
    feePayerScheme: tx.feePayerScheme,
    envelopeVerified: true,
    wireBytes: tx.wireBytes,
    message,
    validUntilSlot: new DataView(advance.data.buffer)
      .getBigUint64(1, true)
      .toString(),
    members: members.map(({ vector, wallet, scheme }, i) => ({
      vector,
      wallet,
      scheme,
      authority: authorities[i],
    })),
    before: ixs.slice(0, first).map(({ programId, accounts, dataBase64 }) => ({
      programId,
      accounts,
      dataBase64,
    })),
    instructions,
    migration,
    signaturesChecked: false,
    instructionsBound: false,
    executionVerified: false,
    finalityVerified: false,
  };
  return { report, members, tx, ixs, index, first };
}

export function inspectVectorAuthorization(wire) {
  return parse(wire).report;
}

// The signed envelope fixes the stage order. CU and logs come from the RPC.
export function inspectVectorCompute(record) {
  return computeReport(record, parse(signedBytesFromRecord(record)));
}

// Hash the instruction sysvar serialization, omitting the contiguous Verify
// group. Index and privileges are those of the signed, compiled message.
function authorizationDigest({ tx, ixs, index, first, members }, pins) {
  const writable = new Set(tx.writableAccountIndices);
  const addresses = tx.accountKeys.map((key) => bs58.decode(key));
  const hash = sha256.create();
  for (const [position, ix] of ixs.entries()) {
    if (position >= first && position < index) continue;
    hash.update(u16(ix.accountIndices.length));
    for (const id of ix.accountIndices) {
      const flags = (id === 0 ? 1 : 0) | (writable.has(id) ? 2 : 0);
      hash.update(Uint8Array.of(flags)).update(addresses[id]);
    }
    hash
      .update(addresses[ix.programIndex])
      .update(u16(ix.data.length))
      .update(ix.data);
  }
  let digest = hash.update(u16(index)).digest();
  for (const [i, m] of members.entries()) {
    digest = sha256(
      concatBytes(
        digest,
        bs58.decode(address(pins[i].previousNonce)),
        m.header,
      ),
    );
  }
  return bs58.encode(digest);
}

function verifyMember(member, pin, message) {
  const { scheme, signature, publicBytes, header } = member;
  check(
    pin.vector === member.vector &&
      pin.scheme === scheme &&
      typeof pin.publicKeyBase64 === "string" &&
      pin.publicKeyBase64.length === 4 * Math.ceil(publicBytes / 3),
    "Unexpected Vector member or key length.",
  );
  const key = decode(pin.publicKeyBase64);
  check(
    key.length === publicBytes && b64(key) === pin.publicKeyBase64,
    "Invalid public key encoding.",
  );
  if (scheme === "Falcon-512") {
    let end = signature.length;
    while (end && signature[end - 1] === 0) end--;
    return end > 0 && falcon512.verify(signature.slice(0, end), message, key);
  }
  if (scheme === "ML-DSA-44") return ml_dsa44.verify(signature, message, key);
  const sig = Signature.fromBytes(signature);
  check(
    sig.leaf() < 255 &&
      same(header.slice(1, 42), key) &&
      new DataView(header.buffer).getUint32(42, true) === sig.leaf() + 1,
    "Unsupported XMSS key transition.",
  );
  if ("minimumLeaf" in pin)
    check(
      Number.isInteger(pin.minimumLeaf) &&
        pin.minimumLeaf >= 0 &&
        pin.minimumLeaf <= sig.leaf(),
      "Unexpected XMSS leaf.",
    );
  VerifyingKey.fromBytes(key).verify(sha256(message), sig);
  return true;
}

function verifyParsed(parsed, expected, bind) {
  const { members, report } = parsed;
  check(
    Array.isArray(expected) && expected.length === members.length,
    "Expected every Vector member in signing order.",
  );
  const pins = members.map((m, i) =>
    fields(expected[i], [
      "vector",
      "scheme",
      "publicKeyBase64",
      ...(bind ? ["previousNonce"] : []),
      ...(bind && m.scheme === "XMSS" ? ["minimumLeaf"] : []),
    ]),
  );
  if (bind)
    check(
      authorizationDigest(parsed, pins) === report.message,
      "Vector authorization does not match the instructions and prior state.",
    );
  const message = concatBytes(prefix, bs58.decode(report.message));
  for (const [i, member] of members.entries()) {
    let ok = false;
    try {
      ok = verifyMember(member, pins[i], message);
    } catch {
      /* Do not expose key data from errors. */
    }
    check(ok, "Vector signature verification failed.");
  }
  return { ...report, signaturesChecked: true, instructionsBound: bind };
}
export function verifyVectorSignatures(wire, expected) {
  return verifyParsed(parse(wire), expected, false);
}
export function verifyVectorAuthorization(wire, priorState) {
  return verifyParsed(parse(wire), priorState, true);
}

// Check only the fields we consume. Other RPC fields such as rentEpoch
// need not fit in a JavaScript integer. Never call a property getter.
const invalidAccount = "Expected a base64 Vector account observation.";
function checkpointField(source, key) {
  check(
    source &&
      typeof source === "object" &&
      Array.isArray(source) === (typeof key === "number"),
    invalidAccount,
  );
  const field = Object.getOwnPropertyDescriptor(source, key);
  check(field?.enumerable && Object.hasOwn(field, "value"), invalidAccount);
  return field.value;
}

// Save the public state before each payment. Initialize and Migrate install
// fresh nonces that cannot be read from their signed transaction bytes.
// The caller must trust the source and timing of the account observation.
export function readVectorCheckpoint(result, expectedVector) {
  return extractCheckpoint(result, expectedVector);
}

// A distinct export prevents older SDKs from silently ignoring a third argument.
export function readVectorCheckpointInWindow(
  result,
  expectedVector,
  slotWindow,
) {
  const bounds = fields(slotWindow, ["firstSlot", "lastSlot"]);
  return extractCheckpoint(result, expectedVector, bounds);
}

function extractCheckpoint(result, expectedVector, bounds) {
  const context = checkpointField(result, "context");
  check(
    !["error", "result", "jsonrpc"].some((key) => Object.hasOwn(result, key)),
    "Expected a bare getAccountInfo result.",
  );
  const slot = checkpointField(context, "slot");
  check(Number.isSafeInteger(slot) && slot > 0, invalidAccount);
  if (bounds) {
    // A later read can still contain the original initialization slot.
    const { firstSlot, lastSlot } = bounds;
    check(
      Number.isSafeInteger(firstSlot) &&
        Number.isSafeInteger(lastSlot) &&
        firstSlot > 0 &&
        firstSlot <= slot &&
        slot <= lastSlot,
      "Vector observation does not match the required slot window.",
    );
  }

  const account = checkpointField(result, "value");
  const encoded = checkpointField(account, "data");
  check(
    checkpointField(account, "owner") === vector &&
      checkpointField(account, "executable") === false &&
      Array.isArray(encoded) &&
      encoded.length === 2 &&
      checkpointField(encoded, 1) === "base64",
    invalidAccount,
  );
  const text = checkpointField(encoded, 0);
  check(
    typeof text === "string" && text.length <= 4 * Math.ceil(21968 / 3),
    invalidAccount,
  );
  const bytes = decode(text);
  const view = new DataView(bytes.buffer);
  if (Object.hasOwn(account, "space")) {
    const space = checkpointField(account, "space");
    check(
      space === bytes.length || space === String(bytes.length),
      invalidAccount,
    );
  }
  check(
    (bytes.length === 157 || bytes.length === 21968) &&
      b64(bytes) === text &&
      view.getBigUint64(96, true) > 0n &&
      view.getBigUint64(96, true) <= BigInt(slot),
    "Invalid Vector account snapshot.",
  );
  const verifier = bs58.encode(bytes.slice(64, 96));
  const scheme = verifiers.get(verifier)?.[0];
  const xmss = scheme === "XMSS";
  check(
    (xmss || scheme === "ML-DSA-44") &&
      bytes.length === (xmss ? 157 : 21968) &&
      view.getUint16(106, true) === (xmss ? 45 : 1312),
    "Expected a complete XMSS or ML-DSA-44 Vector account.",
  );
  const vectorId = address(expectedVector);
  const accountPda = findPda(
    [new TextEncoder().encode("vector"), bytes.slice(32, 64)],
    vector,
  );
  check(
    accountPda.address === vectorId &&
      accountPda.bump === bytes[104] &&
      findPda([bs58.decode(vectorId)], vector).bump === bytes[105],
    "Vector account address or bump mismatch.",
  );
  const key = bytes.slice(112, 112 + (xmss ? 41 : 1312));
  const previousNonce = address(bs58.encode(bytes.slice(0, 32)));
  const checkpoint = {
    vector: vectorId,
    scheme,
    publicKeyBase64: b64(key),
    previousNonce,
  };
  if (xmss) {
    VerifyingKey.fromBytes(key);
    const minimumLeaf = view.getUint32(153, true);
    check(minimumLeaf < 256, "XMSS key exhausted.");
    return { ...checkpoint, minimumLeaf };
  }
  return checkpoint;
}

// Narrow Squads Smart Account profile. Match the complete ExecuteTransactionSync
// encoding for a single vault-zero System transfer with two signing members.
const smart = "SMRTzfY6DfH5ik3TKiyLFfXexV8uSG3d2UksSCYdunG";
const vaultSeed = new TextEncoder().encode("smart_account");
const transferHeader = Uint8Array.of(
  43,
  102,
  248,
  89,
  231,
  97,
  104,
  134,
  0,
  2,
  19,
  0,
  0,
  0,
  1,
  4,
  2,
  2,
  3,
  12,
  0,
  2,
  0,
  0,
  0,
);
function vaultIntent(report) {
  check(
    !report.before.length &&
      !report.migration &&
      report.members.length === 2 &&
      report.instructions.length === 1,
  );
  const [ix] = report.instructions;
  const [settings, program, a, b, vault, to, sys] = ix.accounts;
  check(
    ix.programId === smart &&
      ix.accounts.length === 7 &&
      program === smart &&
      sys === system &&
      new Set(ix.accounts).size === 7,
  );
  check(a === report.members[0].wallet && b === report.members[1].wallet);
  check(
    vault ===
      pda(
        [vaultSeed, bs58.decode(settings), vaultSeed, Uint8Array.of(0)],
        smart,
      ),
    "Unexpected Squads vault.",
  );
  const bytes = decode(ix.dataBase64);
  check(
    bytes.length === 33 && same(bytes.slice(0, 25), transferHeader),
    "Expected a single Squads vault transfer.",
  );
  const lamports = new DataView(bytes.buffer).getBigUint64(25, true);
  check(lamports > 0n);
  return { settings, vault, to, lamports: String(lamports) };
}

function checkRoles({ tx, ixs, members }, intent) {
  const keys = new Set([0]);
  for (const ix of ixs) {
    keys.add(ix.programIndex);
    for (const id of ix.accountIndices) keys.add(id);
  }
  const writable = [
    tx.feePayer,
    ...members.map((m) => m.vector),
    ...(intent ? [intent.vault, intent.to] : []),
  ];
  check(
    keys.size === tx.accountKeys.length &&
      new Set(writable).size === writable.length &&
      tx.writableAccountIndices.length === writable.length &&
      tx.writableAccountIndices.every((i) =>
        writable.includes(tx.accountKeys[i]),
      ),
    "Unexpected account privileges in vault history.",
  );
}

function rotationReport(before, rotation, after, expected, replacement) {
  const bind = replacement !== undefined;
  const first = parse(before);
  const start = verifyParsed(first, expected, bind);
  const from = vaultIntent(start);
  const replacing = start.members.findIndex((m) => m.scheme === "XMSS");
  check(replacing >= 0 && start.members[1 - replacing].scheme === "Falcon-512");
  const initial = first.members[replacing];
  const minimumLeaf = new DataView(initial.header.buffer).getUint32(42, true);
  const middle = parse(rotation);
  const change = verifyParsed(
    middle,
    [{ ...expected[replacing], previousNonce: start.message, minimumLeaf }],
    true,
  );
  check(
    change.migration?.to === "ML-DSA-44" &&
      change.migration.vector === initial.vector,
  );
  if (bind) {
    // Migrate completes the new identity with a fresh nonce. Only the
    // non-rotating member keeps the first payment's message as its nonce.
    check(
      replacement.vector === initial.vector &&
        replacement.scheme === change.migration.to &&
        replacement.publicKeyBase64 === change.migration.publicKeyBase64 &&
        replacement.previousNonce !== change.message &&
        replacement.previousNonce !== start.message &&
        replacement.previousNonce !== expected[replacing].previousNonce,
      "Expected an independent checkpoint for the authorized replacement key.",
    );
  }
  const revised = expected.map((m, i) => {
    if (i !== replacing)
      return bind ? { ...m, previousNonce: start.message } : m;
    return bind
      ? replacement
      : {
          vector: m.vector,
          scheme: "ML-DSA-44",
          publicKeyBase64: change.migration.publicKeyBase64,
        };
  });
  const last = parse(after);
  const end = verifyParsed(last, revised, bind);
  const to = vaultIntent(end);
  check(
    start.feePayer === change.feePayer &&
      start.feePayer === end.feePayer &&
      from.settings === to.settings &&
      from.vault === to.vault,
    "Mismatched fee payer or vault.",
  );
  if (bind) {
    checkRoles(first, from);
    checkRoles(middle);
    checkRoles(last, to);
  }
  return {
    feePayer: start.feePayer,
    feePayerScheme: start.feePayerScheme,
    vault: to.vault,
    settings: to.settings,
    member: change.migration.vector,
    wallet: change.migration.wallet,
    from: change.migration.from,
    to: change.migration.to,
    before: {
      transactionId: start.transactionId,
      recipient: from.to,
      lamports: from.lamports,
    },
    rotationId: change.transactionId,
    after: {
      transactionId: end.transactionId,
      recipient: to.to,
      lamports: to.lamports,
    },
    signaturesChecked: true,
    rotationBound: true,
    paymentsBound: bind,
    executionVerified: false,
    finalityVerified: false,
  };
}

export function compareVectorRotation(before, rotation, after, expected) {
  return rotationReport(before, rotation, after, expected);
}

function historyPins(state) {
  const { falcon, xmss, replacement } = fields(state, [
    "falcon",
    "xmss",
    "replacement",
  ]);
  const keys = ["vector", "scheme", "publicKeyBase64", "previousNonce"];
  const pins = {
    falcon: fields(falcon, keys),
    xmss: fields(xmss, [...keys, "minimumLeaf"]),
    replacement: fields(replacement, keys),
  };
  check(
    pins.falcon.scheme === "Falcon-512" &&
      pins.xmss.scheme === "XMSS" &&
      pins.replacement.scheme === "ML-DSA-44",
    "Expected Falcon, XMSS and replacement ML-DSA checkpoints.",
  );
  return pins;
}

function matchPayment(payment, expected) {
  const { recipient, lamports } = fields(expected, ["recipient", "lamports"]);
  check(
    address(recipient) === payment.recipient &&
      amount(lamports) === BigInt(payment.lamports),
    "Vault payment does not match the requested recipient and amount.",
  );
}

export function verifyVectorRotation(before, rotation, after, state, policy) {
  const { falcon, xmss, replacement } = historyPins(state);
  const rules = fields(policy, [
    "feePayer",
    "settings",
    "vault",
    "before",
    "after",
  ]);
  const result = rotationReport(
    before,
    rotation,
    after,
    [falcon, xmss],
    replacement,
  );
  check(
    result.paymentsBound &&
      result.feePayer === address(rules.feePayer) &&
      result.settings === address(rules.settings) &&
      result.vault === address(rules.vault),
    "Vault history does not match the requested payer or vault.",
  );
  matchPayment(result.before, rules.before);
  matchPayment(result.after, rules.after);
  return { ...result, policyMatched: true, priorStateVerified: false };
}

export function verifyVectorHistory(
  swap,
  before,
  rotation,
  after,
  state,
  policy,
) {
  const pins = historyPins(state);
  const rules = fields(policy, ["swap", "rotation"]);
  const trade = verifyVectorSwap(swap, [pins.falcon], rules.swap);
  pins.falcon.previousNonce = trade.message;
  const result = verifyVectorRotation(
    before,
    rotation,
    after,
    pins,
    rules.rotation,
  );
  check(
    result.feePayer === trade.feePayer,
    "Mismatched swap and vault fee payers.",
  );
  return {
    ...result,
    swapBound: true,
    swap: { transactionId: trade.transactionId, ...trade.swap },
  };
}

const raydium = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
const ata = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const wsol = "So11111111111111111111111111111111111111112";
const raydiumAuthority = pda(
  [new TextEncoder().encode("vault_and_lp_mint_auth_seed")],
  raydium,
);
const tokenAccount = (owner, mint) =>
  pda(
    [owner, token, mint].map((key) => bs58.decode(key)),
    ata,
  );

export function verifyVectorSwap(wire, priorState, policy) {
  const rule = fields(policy, [
    "feePayer",
    "wallet",
    "pool",
    "config",
    "inputVault",
    "outputVault",
    "observation",
    "outputMint",
    "maxInputLamports",
    "minOutputUnits",
  ]);
  const report = verifyVectorAuthorization(wire, priorState);
  check(
    report.members.length === 1 &&
      report.members[0].authority === rule.wallet &&
      report.members[0].wallet === rule.wallet &&
      report.feePayer === rule.feePayer &&
      report.before.length === 2 &&
      report.instructions.length === 4 &&
      !report.migration,
    "Unexpected swap authority or instruction count.",
  );
  const { wallet, outputMint } = rule;
  check(outputMint !== wsol && address(outputMint));
  const input = tokenAccount(wallet, wsol),
    output = tokenAccount(wallet, outputMint);
  const exact = (ix, program, accounts, data) => {
    check(
      ix.programId === program &&
        same(ix.accounts, accounts) &&
        (!data || same(decode(ix.dataBase64), data)),
      "Swap account or instruction mismatch.",
    );
  };
  for (const [i, mint] of [wsol, outputMint].entries()) {
    exact(
      report.before[i],
      ata,
      [report.feePayer, i === 0 ? input : output, wallet, mint, system, token],
      [1],
    );
  }
  const [fund, sync, trade, close] = report.instructions;
  exact(fund, system, [wallet, input]);
  exact(sync, token, [input], [17]);
  exact(trade, raydium, [
    wallet,
    raydiumAuthority,
    rule.config,
    rule.pool,
    input,
    output,
    rule.inputVault,
    rule.outputVault,
    token,
    token,
    wsol,
    outputMint,
    rule.observation,
  ]);
  exact(close, token, [input, wallet, wallet], [9]);
  const transfer = decode(fund.dataBase64),
    swap = decode(trade.dataBase64);
  check(
    transfer.length === 12 &&
      same(transfer.slice(0, 4), [2, 0, 0, 0]) &&
      swap.length === 24 &&
      same(swap.slice(0, 8), [0x8f, 0xbe, 0x5a, 0xda, 0xc4, 0x1e, 0x33, 0xde]),
    "Expected exact-input Raydium CPMM swap.",
  );
  const view = new DataView(swap.buffer);
  const inputLamports = view.getBigUint64(8, true),
    minimumOutputUnits = view.getBigUint64(16, true);
  check(
    inputLamports > 0n &&
      new DataView(transfer.buffer).getBigUint64(4, true) === inputLamports &&
      inputLamports <= amount(rule.maxInputLamports) &&
      minimumOutputUnits >= amount(rule.minOutputUnits),
    "Swap outside input or minimum output policy.",
  );
  return {
    ...report,
    swap: {
      wallet,
      pool: rule.pool,
      inputLamports: String(inputLamports),
      outputMint,
      minimumOutputUnits: String(minimumOutputUnits),
      outputAccount: output,
    },
  };
}
