// Native SOL only. This module has no wallet, sender or arbitrary RPC interface.
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { mainnetGenesis } from "./devnet-rpc.js";
import { inspectEdgenetSettlement } from "./edgenet-settlement.js";
import {
  checkedTransactionIndex,
  copyArchiveBytes,
  decodeRpcJson,
} from "./readiness-archive.js";
import { checkFinalizedRecord } from "./settlement-record.js";
import { deriveMlDsa44Address } from "./typed-signers.js";
import { createTransferMessage, reviewTransfer } from "./transfer.js";
import { address, amount, fields } from "./wire.js";

const edgenet = "wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk";
const developmentFeature = "TxV2Dev111111111111111111111111111111111111";
const system = "11111111111111111111111111111111";
const ttl = 300_000;
const names = [
  "network",
  "source",
  "destination",
  "publicKey",
  "lamports",
  "maxFeeLamports",
];
const finalized = { commitment: "finalized" };
const fail = "Could not verify the Solana migration response.";

function check(ok, reason = fail) {
  if (!ok) throw Error(reason);
}

function cluster(network) {
  check(
    network === "edgenet" || network === "mainnet-beta",
    "Unknown migration network.",
  );
  return network === "edgenet" ? edgenet : mainnetGenesis;
}

function options(value, required) {
  return fields(value, [
    ...required,
    ...(Object.hasOwn(value, "fetch") ? ["fetch"] : []),
  ]);
}

function validate(value) {
  const { network, source, destination, lamports, maxFeeLamports, publicKey } =
    value;
  const genesisHash = cluster(network);
  const payer = ed25519.Point.fromBytes(bs58.decode(address(source)), false);
  check(
    !payer.isSmallOrder() && payer.isTorsionFree(),
    "Expected an Ed25519 wallet.",
  );
  check(
    publicKey instanceof Uint8Array && publicKey.length === 1312,
    "Expected an ML-DSA-44 public key.",
  );
  const key = new Uint8Array(publicKey);
  const canonical = deriveMlDsa44Address(key);
  check(
    address(destination) === canonical.address && destination !== source,
    "Expected the independently pinned canonical ML-DSA-44 destination.",
  );
  amount(lamports);
  amount(maxFeeLamports);
  return {
    network,
    genesisHash,
    source,
    destination,
    lamports,
    maxFeeLamports,
    key,
  };
}

// This is a domain-separated ownership proof, never a Solana transaction.
// No private key, proof or challenge travels to the RPC.
function prefix({
  genesisHash,
  source,
  destination,
  lamports,
  maxFeeLamports,
}) {
  return new TextEncoder().encode(
    JSON.stringify([
      "qavvi:sol-migration:v1",
      genesisHash,
      source,
      destination,
      lamports,
      maxFeeLamports,
    ]),
  );
}

export function createMigrationChallenge(input) {
  const intent = validate(fields(input, names));
  const issued = new Uint8Array(8);
  const now = Date.now();
  new DataView(issued.buffer).setBigUint64(0, BigInt(now), true);
  return Object.freeze({
    challenge: concatBytes(
      prefix(intent),
      issued,
      crypto.getRandomValues(new Uint8Array(32)),
    ),
    context: bs58.decode(intent.destination),
    expiresAt: now + ttl,
  });
}

function ownership(intent, challenge, proof) {
  const domain = prefix(intent);
  const error =
    "Expected a fresh destination ownership proof for this migration.";
  check(
    challenge instanceof Uint8Array &&
      challenge.length === domain.length + 40 &&
      proof instanceof Uint8Array &&
      proof.length === 2420,
    error,
  );
  const bytes = new Uint8Array(challenge);
  const issued = Number(
    new DataView(bytes.buffer).getBigUint64(domain.length, true),
  );
  check(
    domain.every((b, i) => bytes[i] === b) &&
      Number.isSafeInteger(issued) &&
      issued <= Date.now() &&
      Date.now() < issued + ttl &&
      ml_dsa44.verify(new Uint8Array(proof), bytes, intent.key, {
        context: bs58.decode(intent.destination),
      }),
    error,
  );
  return issued + ttl;
}

function reader(network, fetcher = globalThis.fetch) {
  const url =
    network === "edgenet"
      ? "https://edgenet.solana.com"
      : "https://api.mainnet-beta.solana.com";
  return async (method, params = []) => {
    check(
      [
        "getGenesisHash",
        "getVersion",
        "getSlot",
        "getMinimumBalanceForRentExemption",
        "getAccountInfo",
        "getMultipleAccounts",
        "getLatestBlockhash",
        "getFeeForMessage",
        "getTransaction",
      ].includes(method),
    );
    const id = crypto.randomUUID();
    const signal = AbortSignal.timeout(10_000);
    try {
      const response = await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal,
      });
      check(response.status === 200 && !response.redirected && response.body);
      const bytes = new Uint8Array(32 * 1024);
      let size = 0;
      for await (const chunk of response.body) {
        signal.throwIfAborted();
        check(
          chunk instanceof Uint8Array && size + chunk.length <= bytes.length,
        );
        bytes.set(chunk, size);
        size += chunk.length;
      }
      const body = decodeRpcJson(method, bytes.subarray(0, size));
      check(
        body?.jsonrpc === "2.0" &&
          body.id === id &&
          !Object.hasOwn(body, "error") &&
          Object.hasOwn(body, "result"),
      );
      return body.result;
    } catch {
      throw Error(fail);
    }
  };
}

function bank(response, minSlot) {
  check(
    Number.isSafeInteger(response?.context?.slot) &&
      response.context.slot >= minSlot &&
      Object.hasOwn(response, "value"),
    "Stale or malformed Solana observation.",
  );
  return response.value;
}

function positive(n) {
  check(Number.isSafeInteger(n) && n > 0);
  return n;
}

function feature(account, slot) {
  if (account === null) return null;
  check(
    account.owner === "Feature111111111111111111111111111111111111" &&
      account.executable === false &&
      account.space === 9 &&
      Array.isArray(account.data) &&
      account.data.length === 2 &&
      account.data[1] === "base64" &&
      typeof account.data[0] === "string" &&
      /^[A-Za-z0-9+/]{12}$/.test(account.data[0]),
    "Invalid Edgenet feature account.",
  );
  const bytes = Uint8Array.from(atob(account.data[0]), (v) => v.charCodeAt(0));
  if (bytes.every((v) => v === 0)) return null;
  const enabled = Number(new DataView(bytes.buffer).getBigUint64(1, true));
  check(
    bytes[0] === 1 && Number.isSafeInteger(enabled) && enabled <= slot,
    "Invalid activation slot.",
  );
  return enabled;
}

async function readiness(network, read) {
  const genesisHash = cluster(network);
  check(
    (await read("getGenesisHash")) === genesisHash,
    "Wrong Solana genesis hash.",
  );
  const version = (await read("getVersion"))?.["solana-core"];
  check(
    typeof version === "string" && /^[0-9][0-9A-Za-z.+-]{1,60}$/.test(version),
  );
  let slot = positive(await read("getSlot", [finalized]));
  const reserveLamports = String(
    positive(await read("getMinimumBalanceForRentExemption", [0, finalized])),
  );
  // Solana has published only a temporary Edgenet gate. A mainnet account at
  // that same address, or a matching software version, is never authorization.
  let activationSlot = null;
  if (network === "edgenet") {
    const record = await read("getAccountInfo", [
      developmentFeature,
      { ...finalized, encoding: "base64", minContextSlot: slot },
    ]);
    const gate = bank(record, slot);
    slot = record.context.slot;
    activationSlot = feature(gate, slot);
  }
  return Object.freeze({
    network,
    genesisHash,
    slot,
    version,
    reserveLamports,
    featureId: network === "edgenet" ? developmentFeature : null,
    activationSlot,
    status:
      network === "mainnet-beta"
        ? "mainnet-feature-unpinned"
        : activationSlot === null
          ? "edgenet-feature-inactive"
          : "edgenet-test-only",
    canPlan: network === "edgenet" && activationSlot !== null,
    broadcastSupported: false,
  });
}

export function inspectMigrationReadiness(input) {
  const { network, fetch } = options(input, ["network"]);
  return readiness(network, reader(network, fetch));
}

function balance(account) {
  if (account === null) return 0n;
  check(
    account?.owner === system &&
      account.executable === false &&
      account.space === 0 &&
      Array.isArray(account.data) &&
      account.data.length === 2 &&
      account.data[0] === "" &&
      account.data[1] === "base64",
    "Migration requires ordinary System Program accounts.",
  );
  return BigInt(positive(account.lamports));
}
const encode = (bytes) => btoa(String.fromCharCode(...bytes));

export async function planSolMigration(input) {
  const opts = options(input, [...names, "challenge", "proof"]);
  check(
    opts.network === "edgenet",
    "Mainnet migration is disabled. Only Edgenet test SOL is supported.",
  );
  const intent = validate(opts);
  const expiresAt = ownership(intent, opts.challenge, opts.proof);
  const {
    network,
    genesisHash,
    source,
    destination,
    lamports,
    maxFeeLamports,
  } = intent;
  const read = reader(network, opts.fetch);
  const ready = await readiness(network, read);
  check(ready.canPlan, "Edgenet typed signers are inactive.");
  const snapshot = await read("getMultipleAccounts", [
    [source, destination],
    { ...finalized, minContextSlot: ready.slot, encoding: "base64" },
  ]);
  const accounts = bank(snapshot, ready.slot);
  check(Array.isArray(accounts) && accounts.length === 2);
  const before = balance(accounts[0]),
    target = balance(accounts[1]);
  const reserve = BigInt(ready.reserveLamports),
    transfer = BigInt(lamports);
  check(
    target + transfer >= reserve && target + transfer <= 0xffffffffffffffffn,
    "Destination must retain the rent reserve.",
  );
  const block = await read("getLatestBlockhash", [
    { ...finalized, minContextSlot: snapshot.context.slot },
  ]);
  const { blockhash, lastValidBlockHeight } = bank(
    block,
    snapshot.context.slot,
  );
  positive(lastValidBlockHeight);
  const message = createTransferMessage({
    sender: source,
    recipient: destination,
    lamports,
    recentBlockhash: blockhash,
  });
  const quote = await read("getFeeForMessage", [
    encode(message),
    { ...finalized, minContextSlot: block.context.slot },
  ]);
  const fee = BigInt(positive(bank(quote, block.context.slot)));
  check(
    fee <= BigInt(maxFeeLamports),
    "Migration fee exceeds the approved cap.",
  );
  check(
    before >= transfer + fee + reserve,
    "Source must retain the rent reserve after fees.",
  );
  check(Date.now() < expiresAt, "Ownership proof expired.");
  return Object.freeze({
    network,
    genesisHash,
    source,
    destination,
    lamports,
    maxFeeLamports,
    feeLamports: String(fee),
    reserveLamports: ready.reserveLamports,
    sourceAfterLamports: String(before - transfer - fee),
    destinationAfterLamports: String(target + transfer),
    message,
    publicKey: intent.key,
    slot: quote.context.slot,
    lastValidBlockHeight,
    recentBlockhash: blockhash,
    proofExpiresAt: expiresAt,
    format: "legacy",
    sourceScheme: "Ed25519",
    destinationScheme: "ML-DSA-44",
    destinationProofVerified: true,
    broadcastSupported: false,
  });
}

// Rebuild from independently retained terms rather than trusting a serialized
// plan's labels. The original plan belongs to the wallet, outside the RPC.
function signedPlan(plan, signature) {
  check(
    plan?.network === "edgenet" && plan.genesisHash === edgenet,
    "Expected an Edgenet migration.",
  );
  const { source, destination, lamports, maxFeeLamports } = validate(plan);
  check(
    plan.message instanceof Uint8Array && plan.message.length === 150,
    "Expected a legacy SOL payment.",
  );
  const message = new Uint8Array(plan.message);
  const checked = reviewTransfer(message, {
    genesisHash: edgenet,
    sender: source,
    recipient: destination,
    maxLamports: lamports,
  });
  check(
    checked.format === "legacy" &&
      checked.lamports === lamports &&
      checked.recentBlockhash === plan.recentBlockhash,
  );
  check(
    typeof signature === "string" &&
      signature.length >= 64 &&
      signature.length <= 88,
  );
  const sig = bs58.decodeUnsafe(signature);
  check(
    sig?.length === 64 &&
      bs58.encode(sig) === signature &&
      ed25519.verify(sig, message, bs58.decode(source), { zip215: false }),
    "Missing or invalid Ed25519 migration authorization.",
  );
  const fee = amount(plan.feeLamports);
  check(fee <= amount(maxFeeLamports));
  return {
    source,
    destination,
    lamports,
    fee,
    signature,
    minSlot: positive(plan.slot),
    wire: concatBytes(Uint8Array.of(1), sig, message),
  };
}

function settle(record, signed, isFinalized) {
  const { source, destination, lamports, fee, minSlot, wire, signature } = signed;
  const { slot, fee: charged } = checkFinalizedRecord(record, wire, {
    format: "legacy",
    sender: source,
    recipient: destination,
    lamports,
  });
  // Migration pins the exact quote in addition to the wallet's fee cap.
  check(
    slot >= minSlot && BigInt(charged) === fee,
    "Transaction slot or fee disagrees with the migration plan.",
  );
  return Object.freeze({
    network: "edgenet",
    slot,
    signature,
    source,
    destination,
    lamports,
    feeLamports: String(fee),
    finalized: isFinalized,
  });
}

// Require the saved result bytes so duplicate keys and numeric precision
// are checked before an ordinary JSON parse could discard the evidence.
function inspectFunding(bytes, expected) {
  const { plan, signature } = fields(expected, ["plan", "signature"]);
  const signed = signedPlan(plan, signature);
  const record = decodeRpcJson("getTransaction", bytes);
  return { record, receipt: settle(record, signed, false) };
}

export function inspectSolMigrationSettlement(bytes, expected) {
  return inspectFunding(bytes, expected).receipt;
}

// Link two different signed transactions. Ordering and balances come from
// their supplied records, not from the signatures.
export function inspectSolMigrationPair(fundingBytes, nativeBytes, expected) {
  const pins = fields(expected, ["funding", "native"]);
  const { record, receipt: funding } = inspectFunding(fundingBytes, pins.funding);
  const payment = decodeRpcJson("getTransaction", nativeBytes);
  check(payment !== null, "Missing native payment record.");
  const native = inspectEdgenetSettlement(payment, pins.native);
  check(
    funding.destination === native.sender && native.sender === native.feePayer,
    "The native payer does not match the funded address.",
  );

  const fundingIndex = checkedTransactionIndex(record, false) ?? null;
  const nativeIndex = checkedTransactionIndex(payment, false) ?? null;
  const sameSlot = funding.slot === native.slot;
  if (sameSlot && (fundingIndex === null || nativeIndex === null))
    throw Object.assign(Error("Same-slot order requires both transaction indexes."), {
      code: "QAVVI_ORDER_UNKNOWN",
    });
  check(
    sameSlot ? nativeIndex > fundingIndex : native.slot > funding.slot,
    "Invalid migration order. The payment must follow funding.",
  );

  // Both profiles verify fixed System transfer layouts. The destination
  // at index 1 becomes the payer at index 0. Other activity may intervene.
  const change =
    BigInt(payment.meta.preBalances[0]) - BigInt(record.meta.postBalances[1]);
  return Object.freeze({
    funding,
    native,
    fundingIndex,
    nativeIndex,
    order: sameSlot ? "later-index" : "later-slot",
    balanceChangeLamports: String(change),
    finalized: false,
  });
}

// Preserve the v1 field order so the same reviewed inputs reproduce the same pin.
const approvalFields = [
  "network", "genesisHash", "source", "destination", "publicKey", "message",
  "recentBlockhash", "lamports", "feeLamports", "maxFeeLamports", "slot",
];
const fullPlanFields = [
  ...approvalFields, "reserveLamports", "sourceAfterLamports", "destinationAfterLamports",
  "lastValidBlockHeight", "proofExpiresAt", "format", "sourceScheme",
  "destinationScheme", "destinationProofVerified", "broadcastSupported",
];
const digest = (bytes) => bytesToHex(sha256(bytes));

// Only the independently retained terms enter the approval. In particular,
// a record cannot choose its own recipient, signed bytes or last slot.
export function createSolMigrationApproval(fundingBytes, paymentBytes, expected) {
  const { funding, native, lastSlot } = fields(expected, [
    "funding", "native", "lastSlot",
  ]);
  positive(lastSlot);
  const { plan, signature } = fields(funding, ["plan", "signature"]);
  const saved = fields(
    plan,
    Object.hasOwn(plan, "format") ? fullPlanFields : approvalFields,
  );
  const terms = Object.fromEntries(
    approvalFields.map((name) => [name, saved[name]]),
  );
  const payment = fields(native, [
    "transactionId", "wire", "sender", "recipient", "lamports",
  ]);

  // Validate sizes before copying. Hash and serialize the same snapshots that
  // were checked, even when callers use Buffer slices or mutable typed arrays.
  const first = copyArchiveBytes(fundingBytes, 32 * 1024);
  const second = copyArchiveBytes(paymentBytes, 32 * 1024);
  terms.publicKey = copyArchiveBytes(terms.publicKey, 1312);
  terms.message = copyArchiveBytes(terms.message, 150);
  payment.wire = copyArchiveBytes(payment.wire, 3898);
  const pair = inspectSolMigrationPair(first, second, {
    funding: { plan: terms, signature },
    native: payment,
  });
  check(
    pair.native.slot <= lastSlot,
    "Payment exceeds the approved migration window.",
  );

  const approval = {
    format: "qavvi.edgenet-migration.v1",
    funding: {
      sha256: digest(first),
      signature,
      plan: {
        ...terms,
        publicKey: encode(terms.publicKey),
        message: encode(terms.message),
      },
    },
    native: { sha256: digest(second), ...payment, wire: encode(payment.wire) },
    lastSlot,
  };
  const json = JSON.stringify(approval, null, 2) + "\n";
  return Object.freeze({
    json,
    sha256: digest(new TextEncoder().encode(json)),
    pair,
  });
}

export async function verifySolMigrationSettlement(input) {
  const { plan, signature, fetch } = options(input, ["plan", "signature"]);
  const signed = signedPlan(plan, signature);
  const read = reader("edgenet", fetch);
  check(
    (await read("getGenesisHash")) === edgenet,
    "Wrong Solana genesis hash.",
  );
  const record = await read("getTransaction", [
    signature,
    { ...finalized, encoding: "base64", maxSupportedTransactionVersion: 2 },
  ]);
  if (record === null)
    throw Object.assign(Error("Migration has no finalized transaction."), {
      code: "QAVVI_NOT_FINALIZED",
    });
  return settle(record, signed, true);
}
