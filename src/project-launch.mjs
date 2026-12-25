// Read-only decoder for the six v1 Launchpad profiles. Never trust the
// registry's parsed instructions, lookup addresses or transaction ID.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";
import bs58 from "bs58";
import { fields, pda } from "./capsules/wire.js";
import { TOKEN_PROGRAM_ID, associatedTokenAddress } from "./capsules/token.js";

const pump = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const fees = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
export { pump as pumpProgram, fees as pumpFeesProgram };
const amm = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const mayhem = "MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e";
const system = "11111111111111111111111111111111";
const compute = "ComputeBudget111111111111111111111111111111";
const ata = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const token = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const sol = "So11111111111111111111111111111111111111112";
const key = (address) => bs58.decode(address);
const derive = (program, seed, ...keys) =>
  pda([utf8ToBytes(seed), ...keys.map(key)], program);
const event = (program) => derive(program, "__event_authority");
const wrapped = (owner) => associatedTokenAddress(owner, sol);
const globalAccount = derive(pump, "global");
const mintAuthority = derive(pump, "mint-authority");
const mayhemVault = derive(mayhem, "sol-vault");
const mayhemConfig = derive(mayhem, "global-params");
const feeConfig = derive(fees, "fee_config", pump);
const buyRecipient = "5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD";

// Entries are part of the transaction profile. The table account's actual
// contents and availability on the network require a separate observation.
const slots = new Map([
  [1, globalAccount],
  [3, event(pump)],
  [5, amm],
  [6, event(amm)],
  [10, system],
  [11, token],
  [12, TOKEN_PROGRAM_ID],
  [13, ata],
  [14, feeConfig],
  [16, mayhem],
  [18, mayhemConfig],
  [19, mayhemVault],
  [29, buyRecipient],
  [124, sol],
  [151, event(fees)],
  [158, mintAuthority],
]);
function check(ok) {
  if (!ok) throw Error("Launch transaction did not match the signed project.");
}

function checkUri(p, fingerprint) {
  const metadata = [
    "qavvi.launchpad.metadata.v1",
    p.mint,
    p.wallet,
    p.name,
    p.symbol,
    p.description,
    p.website,
    p.treasury,
    p.imageHash,
    fingerprint,
  ];
  if (p.feeWallet)
    metadata.push("pump_shares_v2", 9000, p.feeWallet, 1000, p.feeTable);
  if (p.sponsor)
    metadata.push("sponsored_launch_v1", p.sponsor, p.sponsorLamports);
  if (p.buyLamports)
    metadata.push(
      "buy_exact_quote_in_v3",
      p.buyLamports,
      p.buyMinTokens,
      p.buyRecipient,
    );
  const hash = sha256(utf8ToBytes(JSON.stringify(metadata)));
  const path = p.buyLamports
    ? "l/" +
      btoa(String.fromCharCode(...hash))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .slice(0, -1)
    : "launchpad/v1/metadata/" + p.mint + "/" + bytesToHex(hash);
  check(p.uri === "https://qavvi.xyz/api/" + path);
}

function readMessage(message, p, count) {
  let pos = 0;
  function take(n) {
    check(pos + n <= message.length);
    const span = message.subarray(pos, pos + n);
    pos += n;
    return span;
  }
  const byte = () => take(1)[0];
  // No transaction of at most 1,232 bytes needs a third length byte.
  function size() {
    const low = byte();
    if (low < 128) return low;
    const high = byte();
    check(high > 0 && high < 128);
    return (low & 127) + high * 128;
  }
  const vector = () => take(size());
  if (p.feeTable) check(byte() === 128);
  check(byte() === count && byte() === 0);
  const readonly = byte(),
    fixed = size();
  check(fixed >= count + readonly && readonly > 0);
  const keys = Array.from({ length: fixed }, () => bs58.encode(take(32)));
  const fixedEnd = fixed - readonly;
  check(take(32).some(Boolean)); // A recent blockhash cannot be the zero address.
  const length = size();
  check(length >= 2 && length <= 6);
  const instructions = Array.from({ length }, () => {
    const program = byte();
    check(program >= fixedEnd && program < fixed);
    return { program: keys[program], accounts: vector(), data: vector() };
  });
  let loadedEnd = fixed;
  if (p.feeTable) {
    check(size() === 1 && bs58.encode(take(32)) === p.feeTable);
    for (const writable of [true, false]) {
      for (const index of vector()) {
        check(slots.has(index));
        keys.push(slots.get(index));
        if (writable) loadedEnd++;
      }
    }
  }
  check(
    pos === message.length &&
      new Set(keys).size === keys.length &&
      keys.length <= 64,
  );
  const writable = new Set([
    ...keys.slice(0, fixedEnd),
    ...keys.slice(fixed, loadedEnd),
  ]);
  return { keys, writable, instructions, fixed, loadedEnd };
}

function integer(value, n) {
  const bytes = new Uint8Array(n);
  const view = new DataView(bytes.buffer);
  if (n === 8) view.setBigUint64(0, BigInt(value), true);
  else if (n === 4) view.setUint32(0, value, true);
  else view.setUint16(0, value, true);
  return bytes;
}
function string(s) {
  const bytes = utf8ToBytes(s);
  return concatBytes(integer(bytes.length, 4), bytes);
}

function matchInstructions(tx, p) {
  const { mint, wallet, feeWallet, sponsor, buyLamports } = p;
  const curve = derive(pump, "bonding-curve", mint);
  const account = (owner) => pda([key(owner), key(token), key(mint)], ata);
  const config = derive(fees, "sharing-config", mint);
  const state = derive(mayhem, "mayhem-state", mint);
  const deposits = new Set([mint, curve, account(curve)]);
  const writes = new Set([
    ...deposits,
    wallet,
    mayhem,
    mayhemVault,
    state,
    account(mayhemVault),
  ]);
  let cursor = 0;
  const seen = new Set([sponsor ?? wallet]);
  const invoked = new Set();
  function consume(program, accounts, ...data) {
    const ix = tx.instructions[cursor++];
    check(
      ix?.program === program &&
        ix.accounts.length === accounts.length &&
        ix.accounts.every((idx, n) => tx.keys[idx] === accounts[n]) &&
        bytesToHex(ix.data) === bytesToHex(concatBytes(...data)),
    );
    invoked.add(program);
    seen.add(program);
    for (const addr of accounts) seen.add(addr);
  }
  const units = (feeWallet ? 650000 : 400000) + (buyLamports ? 200000 : 0);
  consume(compute, [], Uint8Array.of(2), integer(units, 4));
  if (sponsor) {
    writes.add(sponsor);
    consume(
      system,
      [sponsor, wallet],
      integer(2, 4),
      integer(p.sponsorLamports, 8),
    );
  }
  const createAccounts = [
    mint,
    mintAuthority,
    curve,
    account(curve),
    globalAccount,
    wallet,
    system,
    token,
    ata,
    mayhem,
    mayhemConfig,
    mayhemVault,
    state,
    account(mayhemVault),
    event(pump),
    pump,
  ];
  check(
    new Set(createAccounts).size === createAccounts.length &&
      !createAccounts.includes(sponsor),
  );
  consume(
    pump,
    createAccounts,
    hexToBytes("d6904cec5f8b31b4"),
    string(p.name),
    string(p.symbol),
    string(p.uri),
    key(wallet),
    new Uint8Array(11),
  );
  if (feeWallet) {
    const vault = derive(pump, "creator-vault", config);
    const pool = derive(amm, "creator_vault", config);
    const common = [event(fees), fees, wallet, globalAccount, mint, config];
    deposits.add(config);
    for (const a of [config, vault, wrapped(vault), pool, wrapped(pool)])
      writes.add(a);
    consume(
      fees,
      [...common, system, curve, pump, event(pump), fees, amm, event(amm)],
      hexToBytes("c34e564c6f34fbd5"),
    );
    consume(
      fees,
      [
        ...common,
        curve,
        vault,
        wrapped(vault),
        system,
        pump,
        event(pump),
        amm,
        event(amm),
        sol,
        TOKEN_PROGRAM_ID,
        ata,
        pool,
        wrapped(pool),
        wallet,
      ],
      hexToBytes("6ffb31064e4e6a1202000000"),
      key(wallet),
      integer(9000, 2),
      key(feeWallet),
      integer(1000, 2),
    );
  }
  if (buyLamports) {
    const volume = derive(pump, "user_volume_accumulator", wallet);
    const destination = account(wallet);
    for (const a of [
      destination,
      wrapped(curve),
      wrapped(wallet),
      volume,
      buyRecipient,
    ])
      writes.add(a);
    consume(
      ata,
      [wallet, destination, wallet, mint, system, token],
      Uint8Array.of(1),
    );
    consume(
      pump,
      [
        globalAccount,
        mint,
        sol,
        token,
        TOKEN_PROGRAM_ID,
        curve,
        account(curve),
        wrapped(curve),
        wallet,
        destination,
        wrapped(wallet),
        volume,
        feeConfig,
        buyRecipient,
        system,
        event(pump),
        pump,
      ],
      hexToBytes("e1f7501ed5b38488"),
      integer(buyLamports, 8),
      integer(p.buyMinTokens, 8),
      Uint8Array.of(0),
    );
  }
  check(
    cursor === tx.instructions.length &&
      tx.keys.every((k) => seen.has(k) && writes.has(k) === tx.writable.has(k)),
  );
  // Reconstruct the compiler's first-use order within each privilege class.
  // Signers and invoked programs must remain in the static key list.
  const signers = new Set([mint, wallet, ...(sponsor ? [sponsor] : [])]);
  const eligible = new Set(feeWallet ? slots.values() : []);
  const groups = [[], [], [], [], []];
  for (const addr of seen) {
    if (signers.has(addr)) groups[0].push(addr);
    else {
      const loaded = eligible.has(addr) && !invoked.has(addr);
      const group = (loaded ? 3 : 1) + (writes.has(addr) ? 0 : 1);
      groups[group].push(addr);
    }
  }
  check(
    tx.fixed === seen.size - groups[3].length - groups[4].length &&
      tx.loadedEnd === tx.fixed + groups[3].length &&
      groups.flat().every((addr, i) => addr === tx.keys[i]),
  );
  return deposits;
}

// These balances are unsigned statements in the supplied receipt. Consistency
// is useful but cannot prove that the sponsor was debited on Solana.
function checkFunding(keys, deposits, meta, p) {
  const { preBalances: before, postBalances: after, fee } = meta;
  check(
    fee === 15000 &&
      Array.isArray(before) &&
      Array.isArray(after) &&
      before.length === keys.length &&
      after.length === keys.length,
  );
  let remaining = p.sponsorLamports;
  keys.forEach((addr, i) => {
    const a = before[i],
      b = after[i];
    check(
      Number.isSafeInteger(a) && a >= 0 && Number.isSafeInteger(b) && b >= 0,
    );
    if (i === 0) check(a - b === remaining + fee);
    else if (deposits.delete(addr)) {
      check(a === 0 && b > 0 && b <= remaining);
      remaining -= b;
    } else check(a === b);
  });
  check(deposits.size === 0 && remaining === 0);
}

// Project only the fields used by this decoder. RPC responses can contain
// logs and unrelated instructions which must never make it into the report.
function own(object, name) {
  const field = Object.getOwnPropertyDescriptor(object, name);
  check(field?.enumerable && Object.hasOwn(field, "value"));
  return field.value;
}

function vector(values, limit) {
  check(Array.isArray(values) && values.length <= limit);
  return Array.from({ length: values.length }, (_, i) => own(values, i));
}

export function readProjectExecution(input) {
  const meta = own(input, "meta");
  const out = {
    slot: own(input, "slot"),
    version: Object.hasOwn(input, "version")
      ? own(input, "version")
      : undefined,
    transaction: vector(own(input, "transaction"), 2),
    meta: { err: own(meta, "err"), fee: own(meta, "fee") },
  };
  for (const field of ["preBalances", "postBalances"]) {
    if (Object.hasOwn(meta, field))
      out.meta[field] = vector(own(meta, field), 64);
  }
  if (Object.hasOwn(meta, "loadedAddresses")) {
    const keys = own(meta, "loadedAddresses");
    out.meta.loadedAddresses = {
      writable: vector(own(keys, "writable"), 64),
      readonly: vector(own(keys, "readonly"), 64),
    };
  }
  return out;
}

function compareLoaded(tx, loaded) {
  if (tx.keys.length === tx.fixed && loaded === undefined) return;
  for (const [name, begin, end] of [
    ["writable", tx.fixed, tx.loadedEnd],
    ["readonly", tx.loadedEnd, tx.keys.length],
  ]) {
    const actual = loaded[name];
    check(
      Array.isArray(actual) &&
        actual.length === end - begin &&
        tx.keys.slice(begin, end).every((k, i) => actual[i] === k),
    );
  }
}

export function checkLaunchBinding(p, fingerprint, proof, observation, trace) {
  checkUri(p, fingerprint);
  const { signature, execution } = fields(proof, ["signature", "execution"]);
  const e = readProjectExecution(execution);
  check(
    p.feeTable
      ? e.version === 0
      : e.version === undefined || e.version === "legacy",
  );
  check(
    Number.isSafeInteger(e.slot) &&
      e.slot > 0 &&
      e.meta.err === null &&
      Number.isSafeInteger(e.meta.fee) &&
      e.meta.fee > 0,
  );
  check(
    Array.isArray(e.transaction) &&
      e.transaction.length === 2 &&
      e.transaction[1] === "base64",
  );
  const encoded = e.transaction[0];
  check(typeof encoded === "string" && encoded.length <= 1644);
  const raw = atob(encoded);
  check(raw.length <= 1232 && btoa(raw) === encoded);
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  const count = p.sponsor ? 3 : 2;
  const message = bytes.subarray(1 + 64 * count);
  check(bytes[0] === count && bytesToHex(sha256(message)) === p.messageHash);
  const tx = readMessage(message, p, count);
  const expected = new Set([
    p.mint,
    p.wallet,
    ...(p.sponsor ? [p.sponsor] : []),
  ]);
  check(expected.size === count && tx.keys[0] === (p.sponsor ?? p.wallet));
  for (let i = 0; i < count; i++) {
    const signer = key(tx.keys[i]);
    const point = ed25519.Point.fromBytes(signer, false);
    const sig = bytes.subarray(1 + 64 * i, 65 + 64 * i);
    check(
      expected.delete(tx.keys[i]) &&
        !point.isSmallOrder() &&
        point.isTorsionFree() &&
        ed25519.verify(sig, message, signer, { zip215: false }),
    );
    if (i === 0) check(bs58.encode(sig) === signature);
  }
  const deposits = matchInstructions(tx, p);
  if (p.sponsor) checkFunding(tx.keys, deposits, e.meta, p);
  if (observation) {
    const rpc = observation.transaction;
    check(
      rpc.slot === e.slot &&
        rpc.version === (p.feeTable ? 0 : "legacy") &&
        rpc.meta.err === null &&
        rpc.meta.fee === e.meta.fee &&
        Array.isArray(rpc.transaction) &&
        rpc.transaction.length === 2 &&
        rpc.transaction[0] === encoded &&
        rpc.transaction[1] === "base64",
    );
    compareLoaded(tx, rpc.meta.loadedAddresses);
    if (p.sponsor) {
      for (const name of ["preBalances", "postBalances"]) {
        const actual = rpc.meta[name];
        check(
          Array.isArray(actual) &&
            actual.length === tx.keys.length &&
            tx.keys.every((_, i) => actual[i] === e.meta[name][i]),
        );
      }
    }
  }
  // Snapshot only validated values, before the caller can edit the export.
  // The public two-export comparison never includes packets or balances.
  if (trace) {
    trace.launch = Object.freeze({ slot: e.slot, feeLamports: e.meta.fee });
    if (trace.captureExecution) {
      trace.packet = encoded;
      if (p.sponsor) trace.balances = [e.meta.preBalances, e.meta.postBalances];
    }
  }
  return Object.freeze({
    signature,
    messageHash: p.messageHash,
    version: p.feeTable ? 0 : "legacy",
    signedFeeRecipient: p.feeWallet ?? null,
    signedTransactionVerified: true,
    executionVerified: false,
  });
}
