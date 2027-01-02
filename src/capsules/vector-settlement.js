// Read-only reconciliation of the Vector challenge swap. Signatures bind
// instructions. The RPC supplies all claims about execution and commitment.
import bs58 from "bs58";
import { devnetRpc, genesis } from "./devnet-rpc.js";
import { denseArray, executionRecord, ownField } from "./readiness-archive.js";
import { inspectReadiness } from "./readiness-inspect.js";
import { createSwapMessage } from "./swap.js";
import { TOKEN_PROGRAM_ID as token } from "./token.js";
import { verifyVectorSwap } from "./vector.js";
import { amount, fields, parseInstruction } from "./wire.js";

const system = "11111111111111111111111111111111";
const native = "So11111111111111111111111111111111111111112";
const u64Max = 0xffff_ffff_ffff_ffffn;
const invalid = "Invalid Vector swap execution record.";
const balances = "Vector swap balance mismatch.";
const calls = "Unexpected Vector swap inner instructions.";
const encode = (data) => btoa(String.fromCharCode(...data));
const decode = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const same = (a, b) =>
  denseArray(a, b.length) && b.every((v, i) => Object.is(v, a[i]));

function check(ok, reason = invalid) {
  if (!ok) throw Error(reason);
}

// Native RPC uses JSON numbers. Archived @solana/kit results preserve
// integers as decimal strings. Never round an unsafe number into an amount.
function unsigned(value) {
  if (typeof value === "number") {
    check(Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0));
  } else {
    check(typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value));
  }
  const result = BigInt(value);
  check(result <= u64Max);
  return result;
}

function prepare(expected) {
  const {
    wire,
    priorState,
    policy,
    outputDecimals,
    maxFeeLamports,
    maxPayerDebitLamports,
  } = fields(expected, [
    "wire",
    "priorState",
    "policy",
    "outputDecimals",
    "maxFeeLamports",
    "maxPayerDebitLamports",
  ]);
  check(
    wire instanceof Uint8Array &&
      wire.buffer instanceof ArrayBuffer &&
      wire.length > 0 &&
      wire.length <= 4096 &&
      wire[0] === 0x81,
    "Expected a signed Solana v1 transaction.",
  );
  check(
    Number.isInteger(outputDecimals) &&
      outputDecimals >= 0 &&
      outputDecimals <= 255 &&
      !Object.is(outputDecimals, -0),
    "Expected trusted output mint decimals.",
  );
  // Verify everything supplied by the app before a network call. Only
  // derived values and a private copy of the wire survive across awaits.
  const bytes = new Uint8Array(wire);
  const report = verifyVectorSwap(bytes, priorState, policy);
  const tx = inspectReadiness(bytes);
  const { swap, feePayer, members, instructions } = report;
  const { accountKeys: keys, config, writableAccountIndices } = tx;
  const trade = instructions[2];

  // Derive the canonical pool, vaults, observation account and both ATAs
  // independently. All roles except the repeated token program are distinct.
  const direct = parseInstruction(
    createSwapMessage({
      sender: swap.wallet,
      genesisHash: genesis,
      pool: swap.pool,
      ammConfig: trade.accounts[2],
      inputMint: native,
      outputMint: swap.outputMint,
      amountIn: swap.inputLamports,
      minimumAmountOut: swap.minimumOutputUnits,
      recentBlockhash: tx.lifetime,
    }),
  );
  const writable = new Set([
    feePayer,
    members[0].vector,
    ...direct.accounts.filter((a) => a.writable).map((a) => a.address),
  ]);
  check(
    trade.programId === direct.program &&
      same(
        trade.accounts,
        direct.accounts.map((a) => a.address),
      ) &&
      trade.dataBase64 === encode(direct.data) &&
      tx.instructions.length === 5 &&
      keys.length === 21 &&
      new Set(
        tx.instructions.flatMap((ix) => [
          ix.programIndex,
          ...ix.accountIndices,
        ]),
      ).size === keys.length &&
      writable.size === 9 &&
      writableAccountIndices.length === writable.size &&
      writableAccountIndices.every((i) => writable.has(keys[i])),
    "Unexpected Vector swap route or account permissions.",
  );
  // Exactly one signature, no signature precompiles. V1 specifies the
  // priority fee directly in lamports, independent of compute units used.
  const fee = 5000n + BigInt(config.priorityFeeLamports);
  const payerLimit = amount(maxPayerDebitLamports);
  check(
    fee <= amount(maxFeeLamports) && fee < payerLimit,
    "Vector swap fee above limit.",
  );
  const [, poolAuthority, , , source, , inputVault, outputVault] =
    trade.accounts;
  return {
    report,
    config,
    keys,
    source,
    poolAuthority,
    inputVault,
    outputVault,
    outputDecimals,
    encoded: encode(bytes),
    computeLimit:
      config.mask & 4 ? BigInt(config.computeUnitLimit) : 1_400_000n,
    fee,
    payerLimit,
  };
}

function inspectRecord(input, path) {
  if (input === null)
    throw Object.assign(Error("No devnet swap record found."), {
      code: "QAVVI_NOT_FINALIZED",
    });
  const { report, encoded, fee, config } = path;
  const record = executionRecord(input, {
    transactionId: report.transactionId,
    config,
  });
  const slot = unsigned(record.slot);
  check(
    slot > 0n &&
      slot <= BigInt(Number.MAX_SAFE_INTEGER) &&
      slot <= BigInt(report.validUntilSlot) &&
      record.version === 1 &&
      same(record.transaction, [encoded, "base64"]),
    "Swap record differs from the signed transaction or exceeded its expiry.",
  );
  const { meta } = record;
  check(meta?.err === null && unsigned(meta.fee) === fee);
  if (Object.hasOwn(meta, "computeUnitsConsumed")) {
    const units = unsigned(meta.computeUnitsConsumed);
    check(units > 0n && units <= path.computeLimit);
  }
  if (Object.hasOwn(meta, "status"))
    check(fields(meta.status, ["Ok"]).Ok === null);
  if (Object.hasOwn(meta, "loadedAddresses")) {
    const { writable, readonly } = fields(meta.loadedAddresses, [
      "writable",
      "readonly",
    ]);
    check(denseArray(writable, 0) && denseArray(readonly, 0));
  }
  check(meta.rewards == null || denseArray(meta.rewards, 0));
  return { slot: Number(slot), meta };
}

function checkLamports(meta, path) {
  const {
    keys,
    source,
    inputVault,
    fee,
    payerLimit,
    report: { feePayer, swap },
  } = path;
  check(
    denseArray(meta.preBalances, keys.length) &&
      denseArray(meta.postBalances, keys.length),
    balances,
  );
  const before = new Map(
    keys.map((key, i) => [key, unsigned(meta.preBalances[i])]),
  );
  const after = new Map(
    keys.map((key, i) => [key, unsigned(meta.postBalances[i])]),
  );
  const input = BigInt(swap.inputLamports);
  const payerDebit = before.get(feePayer) - after.get(feePayer);
  check(
    payerDebit > fee && payerDebit <= payerLimit,
    "Vector swap payer debit outside limits.",
  );

  // The payer funds a new WSOL ATA. Closing it sends its rent to the
  // Vector wallet. A new output ATA costs the same rent and stays open.
  const created = before.get(swap.outputAccount) === 0n;
  const rent = created ? after.get(swap.outputAccount) : payerDebit - fee;
  check(
    rent > 0n &&
      payerDebit === fee + (created ? 2n : 1n) * rent &&
      before.get(source) === 0n &&
      after.get(source) === 0n &&
      before.get(swap.wallet) >= input &&
      input + rent <= u64Max,
    balances,
  );
  const changes = new Map([
    [feePayer, -payerDebit],
    [swap.wallet, rent - input],
    [inputVault, input],
    [swap.outputAccount, created ? rent : 0n],
  ]);
  for (const key of keys) {
    check(
      after.get(key) - before.get(key) === (changes.get(key) ?? 0n),
      balances,
    );
  }
  return { created, rent, payerDebit, input, before };
}

function checkTokens(meta, path, funds) {
  const {
    keys,
    inputVault,
    outputVault,
    poolAuthority,
    outputDecimals,
    report: { swap },
  } = path;
  const assets = new Map([
    [inputVault, [poolAuthority, native, 9]],
    [outputVault, [poolAuthority, swap.outputMint, outputDecimals]],
    [swap.outputAccount, [swap.wallet, swap.outputMint, outputDecimals]],
  ]);
  function read(rows, missingOutput) {
    check(denseArray(rows, missingOutput ? 2 : 3), balances);
    const values = new Map();
    if (missingOutput) values.set(swap.outputAccount, 0n);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const index = ownField(row, "accountIndex");
      check(
        Number.isInteger(index) && index >= 0 && index < keys.length,
        balances,
      );
      const key = keys[index];
      check(assets.has(key) && !values.has(key), balances);
      const [owner, mint, decimals] = assets.get(key);
      const value = ownField(row, "uiTokenAmount");
      const units = ownField(value, "amount");
      check(
        ownField(row, "owner") === owner &&
          ownField(row, "mint") === mint &&
          ownField(row, "programId") === token &&
          Object.is(ownField(value, "decimals"), decimals) &&
          typeof units === "string",
        balances,
      );
      values.set(key, unsigned(units));
    }
    return values;
  }
  const before = read(meta.preTokenBalances, funds.created);
  const after = read(meta.postTokenBalances, false);
  const change = (key) => after.get(key) - before.get(key);
  const output = change(swap.outputAccount);
  check(
    funds.before.get(inputVault) > before.get(inputVault) &&
      funds.before.get(outputVault) > 0n &&
      change(inputVault) === funds.input &&
      output >= BigInt(swap.minimumOutputUnits) &&
      change(outputVault) === -output,
    balances,
  );
  return output;
}

function transferChecked(value, decimals) {
  const data = new Uint8Array(10);
  data[0] = 12;
  new DataView(data.buffer).setBigUint64(1, value, true);
  data[9] = decimals;
  return data;
}

// Recreate every inner call from trusted addresses, verified instructions
// and reconciled balances. No additional CPI is allowed at any depth.
function checkCalls(groups, path, funds, output) {
  const {
    keys,
    inputVault,
    outputVault,
    source,
    poolAuthority,
    outputDecimals,
    report,
  } = path;
  const { wallet, outputAccount, outputMint } = report.swap;
  let cursor = 0;
  check(denseArray(groups, funds.created ? 3 : 2), calls);
  function group(index, size) {
    const g = groups[cursor++];
    const instructions = ownField(g, "instructions");
    check(
      Object.is(ownField(g, "index"), index) && denseArray(instructions, size),
      calls,
    );
    return instructions;
  }
  function call(ix, program, accounts, data, depth = 2) {
    check(
      ownField(ix, "programIdIndex") === keys.indexOf(program) &&
        ownField(ix, "stackHeight") === depth &&
        same(
          ownField(ix, "accounts"),
          accounts.map((key) => keys.indexOf(key)),
        ) &&
        ownField(ix, "data") === bs58.encode(data),
      calls,
    );
  }
  function setup(index, account, mint) {
    const setupCalls = group(index, 4);
    // System CreateAccount, rent (u64), SPL account layout (165 bytes), owner.
    const create = new Uint8Array(52);
    const view = new DataView(create.buffer);
    view.setBigUint64(4, funds.rent, true);
    view.setBigUint64(12, 165n, true);
    create.set(bs58.decode(token), 20);
    call(setupCalls[0], token, [mint], Uint8Array.of(21, 7, 0));
    call(setupCalls[1], system, [report.feePayer, account], create);
    call(setupCalls[2], token, [account], Uint8Array.of(22));
    call(
      setupCalls[3],
      token,
      [account, mint],
      Uint8Array.of(18, ...bs58.decode(wallet)),
    );
  }
  setup(0, source, native);
  if (funds.created) setup(1, outputAccount, outputMint);
  const execution = group(4, 6);
  // Passthrough invokes funding, SyncNative, the trade, then CloseAccount.
  // Raydium makes the two nested SPL transfers before returning.
  for (const [i, ix] of report.instructions.entries()) {
    call(
      execution[i === 3 ? 5 : i],
      ix.programId,
      ix.accounts,
      decode(ix.dataBase64),
    );
  }
  call(
    execution[3],
    token,
    [source, native, inputVault, wallet],
    transferChecked(funds.input, 9),
    3,
  );
  call(
    execution[4],
    token,
    [outputVault, outputMint, outputAccount, poolAuthority],
    transferChecked(output, outputDecimals),
    3,
  );
}

function reconcile(record, path, rpcFinalized) {
  const { slot, meta } = inspectRecord(record, path);
  const funds = checkLamports(meta, path);
  const output = checkTokens(meta, path, funds);
  checkCalls(meta.innerInstructions, path, funds, output);
  const { report, inputVault, outputVault, outputDecimals, fee } = path;
  return Object.freeze({
    transactionId: report.transactionId,
    slot,
    validUntilSlot: report.validUntilSlot,
    feePayer: report.feePayer,
    feePayerScheme: report.feePayerScheme,
    vector: report.members[0].vector,
    scheme: report.members[0].scheme,
    ...report.swap,
    inputMint: native,
    inputAccount: path.source,
    inputVault,
    outputVault,
    outputDecimals,
    outputUnits: String(output),
    feeLamports: String(fee),
    payerDebitLamports: String(funds.payerDebit),
    walletDebitLamports: String(funds.input - funds.rent),
    inputAccountRentLamports: String(funds.rent),
    outputAccountRentLamports: String(funds.created ? funds.rent : 0n),
    outputAccountCreated: funds.created,
    signaturesChecked: true,
    instructionsBound: true,
    balancesMatched: true,
    innerInstructionsMatched: true,
    executionSource: "rpc",
    rpcFinalized,
    executionVerified: false,
    finalityVerified: false,
  });
}

export function inspectVectorSwapSettlement(record, expected) {
  return reconcile(record, prepare(expected), false);
}

export async function verifyVectorSwapSettlement(
  expected,
  fetcher = globalThis.fetch,
) {
  const path = prepare(expected);
  check(
    (await devnetRpc(fetcher, "getGenesisHash", [])) === genesis,
    "Wrong Solana network.",
  );
  const record = await devnetRpc(fetcher, "getTransaction", [
    path.report.transactionId,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 1,
    },
  ]);
  return reconcile(record, path, true);
}
