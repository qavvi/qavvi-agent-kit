import bs58 from "bs58";
import {
  address,
  amount as atomic,
  fields,
  encodeInstruction,
  parseInstruction,
  pda,
} from "./wire.js";

export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const associatedProgram = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const wrappedSol = "So11111111111111111111111111111111111111112";
const maxU64 = 0xffff_ffff_ffff_ffffn;
const transferChecked = 12;

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

export function associatedTokenAddress(owner, mint) {
  return pda(
    [
      bs58.decode(address(owner)),
      bs58.decode(TOKEN_PROGRAM_ID),
      bs58.decode(address(mint)),
    ],
    associatedProgram,
  );
}

function validateTerms({ sender, recipient, mint, decimals }) {
  address(sender);
  address(recipient);
  address(mint);
  check(
    new Set([sender, recipient, mint, TOKEN_PROGRAM_ID]).size === 4,
    "Expected distinct transfer addresses.",
  );
  check(
    Number.isInteger(decimals) &&
      decimals >= 0 &&
      decimals <= 255 &&
      !Object.is(decimals, -0),
    "Expected mint decimals as a byte.",
  );
  check(
    mint !== wrappedSol || decimals === 9,
    "Incorrect wrapped SOL decimals.",
  );
}

export function normalizeTokenPolicy(value) {
  const policy = fields(value, [
    "kind",
    "genesisHash",
    "sender",
    "recipient",
    "mint",
    "decimals",
    "maxAmount",
  ]);
  check(policy.kind === "spl-transfer", "Expected an SPL transfer policy.");
  address(policy.genesisHash);
  validateTerms(policy);
  atomic(policy.maxAmount);
  return Object.freeze(policy);
}

// The only authority is the payer. Neither a delegated authority nor extra
// multisignature accounts are accepted. The mint must be read-only.
function transferAccounts({ sender, recipient, mint }) {
  return [
    {
      address: associatedTokenAddress(sender, mint),
      writable: true,
      signer: false,
    },
    { address: mint, writable: false, signer: false },
    {
      address: associatedTokenAddress(recipient, mint),
      writable: true,
      signer: false,
    },
    { address: sender, writable: true, signer: true },
  ];
}

export function createTokenTransferMessage({
  sender,
  recipient,
  mint,
  decimals,
  amount,
  recentBlockhash,
  format = "legacy",
}) {
  const terms = { sender, recipient, mint, decimals };
  validateTerms(terms);
  const data = new Uint8Array(10);
  data[0] = transferChecked;
  new DataView(data.buffer).setBigUint64(1, atomic(amount), true);
  data[9] = decimals;
  return encodeInstruction({
    sender,
    format,
    recentBlockhash,
    program: TOKEN_PROGRAM_ID,
    accounts: transferAccounts(terms),
    data,
  });
}

export function reviewTokenTransfer(message, policy) {
  const terms = normalizeTokenPolicy(policy);
  const { sender, format, recentBlockhash, program, accounts, data } =
    parseInstruction(message);
  check(
    program === TOKEN_PROGRAM_ID &&
      sender === terms.sender &&
      data.length === 10 &&
      data[0] === transferChecked &&
      data[9] === terms.decimals,
    "Expected a classic SPL Token TransferChecked with the approved mint decimals.",
  );
  const expected = transferAccounts(terms);
  check(
    accounts.length === expected.length &&
      expected.every(
        (key, i) =>
          key.address === accounts[i].address &&
          key.signer === accounts[i].signer &&
          key.writable === accounts[i].writable,
      ),
    "Wrong token accounts or transfer authority.",
  );
  const value = new DataView(
    data.buffer,
    data.byteOffset,
    data.byteLength,
  ).getBigUint64(1, true);
  check(
    value > 0n && value <= BigInt(terms.maxAmount),
    "Token transfer outside policy limit.",
  );
  return Object.freeze({
    kind: terms.kind,
    sender,
    recipient: terms.recipient,
    mint: terms.mint,
    decimals: terms.decimals,
    amount: value.toString(),
    source: accounts[0].address,
    destination: accounts[2].address,
    recentBlockhash,
    format,
  });
}

// Query one confirmed slot for all state used in this decision. The wallet
// trusts its own RPC. The RPC sees these addresses, never the signed Capsule.
export async function readAccounts(connection, addresses) {
  const keys = addresses.map((key) => {
    const value = address(key);
    return { toBase58: () => value };
  });
  const response = await connection.getMultipleAccountsInfoAndContext(
    keys,
    "confirmed",
  );
  const slot = response?.context?.slot;
  const infos = response?.value;
  check(
    Number.isSafeInteger(slot) &&
      slot >= 0 &&
      Array.isArray(infos) &&
      infos.length === keys.length,
    "Invalid Solana account response.",
  );
  const accounts = Array.from(infos, (info) => {
    check(
      info?.executable === false &&
        info.data instanceof Uint8Array &&
        info.data.length <= 65536,
      "Required Solana account unavailable or invalid.",
    );
    const owner =
      typeof info.owner === "string" ? info.owner : info.owner?.toBase58();
    return { owner: address(owner), data: new Uint8Array(info.data) };
  });
  return { slot, accounts };
}

function tokenState(info, size) {
  check(
    info.owner === TOKEN_PROGRAM_ID && info.data.length === size,
    "Expected a classic SPL Token account owned by the Token Program.",
  );
  return new DataView(
    info.data.buffer,
    info.data.byteOffset,
    info.data.byteLength,
  );
}

// Fixed classic SPL Mint and Account layouts, in little endian. Reject
// Token-2022 and extended accounts, even with matching base layouts.
export function checkMint(info, decimals) {
  const view = tokenState(info, 82);
  check(
    view.getUint32(0, true) <= 1 &&
      view.getUint32(46, true) <= 1 &&
      view.getUint8(45) === 1 &&
      view.getUint8(44) === decimals,
    "Unexpected mint state or decimals.",
  );
}

export function checkTokenAccount(
  info,
  { mint, owner, minAmount = 0n, maxCredit = 0n },
) {
  const view = tokenState(info, 165);
  check(
    bs58.encode(info.data.subarray(0, 32)) === mint &&
      bs58.encode(info.data.subarray(32, 64)) === owner,
    "Token account mint or authority changed.",
  );
  check(
    view.getUint8(108) === 1 &&
      view.getUint32(72, true) === 0 &&
      view.getBigUint64(121, true) === 0n &&
      view.getUint32(129, true) === 0,
    "Token account is uninitialized, frozen, delegated or has a close authority.",
  );
  const native = view.getUint32(109, true);
  check(
    mint === wrappedSol
      ? native === 1 && view.getBigUint64(113, true) > 0n
      : native === 0,
    "Inconsistent wrapped SOL state.",
  );
  const balance = view.getBigUint64(64, true);
  check(
    balance >= BigInt(minAmount) && balance + BigInt(maxCredit) <= maxU64,
    "Insufficient token balance or token account capacity.",
  );
  return balance;
}

export async function assertTokenAccounts(transfer, connection) {
  const { mint, sender, recipient, source, destination, decimals, amount } =
    transfer;
  check(
    source === associatedTokenAddress(sender, mint) &&
      destination === associatedTokenAddress(recipient, mint),
    "Expected associated token accounts.",
  );
  const {
    slot,
    accounts: [mintInfo, from, to],
  } = await readAccounts(connection, [mint, source, destination]);
  checkMint(mintInfo, decimals);
  checkTokenAccount(from, { mint, owner: sender, minAmount: atomic(amount) });
  checkTokenAccount(to, { mint, owner: recipient, maxCredit: atomic(amount) });
  return slot;
}
