// Experimental Vector authorization on Solana devnet. No broadcast path.
// The TDX worker checks the direct Raydium instruction. The client alone
// constructs the outer Vector transaction and verifies both authorizations.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { genesis, devnetRpc } from "./devnet-rpc.js";
import { createSwapMessage, reviewSwap } from "./swap.js";
import { assertFreshDevnetQuote } from "./quote.js";
import { verifySolanaReview } from "./review.js";
import { verifyDevnetPqSwapSettlement } from "./pq-settlement.js";
import { address, fields } from "./wire.js";
import {
  deriveDevnetVector,
  vectorProgram,
  vectorData,
  vectorPlan,
  attachDevnetFeeSignature,
  copyBytes,
  requirePq as check,
  equalBytes,
} from "./vector-v1.js";

export {
  deriveDevnetVector,
  createDevnetVectorRegistration,
  attachDevnetFeeSignature,
  vectorProgram,
} from "./vector-v1.js";
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const version = "qavvi.devnet.vector.ml-dsa-44.v1";
const sysVersion = 522350558n;
const payloadSize = 2420;
const encode = (bytes) => btoa(String.fromCharCode(...bytes));
function decode(text, n) {
  check(
    typeof text === "string" &&
      text.length > 0 &&
      text.length <= Math.ceil(n / 3) * 4,
    "Invalid base64 length.",
  );
  const b = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  check(b.length === n && encode(b) === text, "Invalid byte encoding.");
  return b;
}
function stateData(a, n, owner, executable) {
  check(
    a?.owner === owner &&
      a.executable === executable &&
      a.data?.[1] === "base64",
    "Unexpected Vector account.",
  );
  return decode(a.data[0], n);
}
async function state(key, slot, fetcher) {
  const authority = deriveDevnetVector(key);
  check(
    (await devnetRpc(fetcher, "getGenesisHash", [])) === genesis,
    "Devnet required.",
  );
  const config = {
    encoding: "base64",
    commitment: "confirmed",
    minContextSlot: slot,
  };
  const [result, release] = await Promise.all([
    devnetRpc(fetcher, "getMultipleAccounts", [
      [vectorProgram, authority],
      config,
    ]),
    devnetRpc(fetcher, "getAccountInfo", [
      vectorData,
      { ...config, dataSlice: { offset: 0, length: 12 } },
    ]),
  ]);
  const n = result?.context?.slot;
  check(
    Number.isSafeInteger(n) &&
      n >= slot &&
      Number.isSafeInteger(release?.context?.slot) &&
      release.context.slot >= slot,
    "Stale account record.",
  );
  const program = stateData(result.value[0], 36, loader, true);
  const header = stateData(release.value, 12, loader, false);
  check(
    new DataView(program.buffer).getUint32(0, true) === 2 &&
      bs58.encode(program.slice(4)) === vectorData &&
      new DataView(header.buffer).getUint32(0, true) === 3 &&
      new DataView(header.buffer).getBigUint64(4, true) === sysVersion,
    "Unrecognized Vector deployment.",
  );
  const data = stateData(result.value[1], 21932, vectorProgram, false);
  check(
    data[72] === 5 &&
      equalBytes(data.slice(32, 64), sha256(key)) &&
      equalBytes(data.slice(76, 1388), key),
    "Wrong ML-DSA-44 key.",
  );
  return { authority, nonce: data.slice(0, 32), slot: n };
}
function checkRoute(s) {
  const w = "So11111111111111111111111111111111111111112",
    u = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
  const forward = s.inputMint === w;
  check(
    s.genesisHash === genesis &&
      s.pool === "GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi" &&
      s.ammConfig === "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy" &&
      s.inputMint === (forward ? w : u) &&
      s.outputMint === (forward ? u : w) &&
      s.inputDecimals === (forward ? 9 : 6) &&
      s.outputDecimals === (forward ? 6 : 9) &&
      BigInt(s.amountIn) <= 10n ** BigInt(s.inputDecimals),
    "Unsupported devnet pair or amount.",
  );
}
function terms(s, feePayer) {
  checkRoute(s);
  return Object.freeze({
    feePayer,
    authority: s.sender,
    pool: s.pool,
    inputMint: s.inputMint,
    outputMint: s.outputMint,
    source: s.source,
    destination: s.destination,
    inputVault: s.inputVault,
    outputVault: s.outputVault,
    inputDecimals: s.inputDecimals,
    outputDecimals: s.outputDecimals,
    amountIn: s.amountIn,
    minimumAmountOut: s.minimumAmountOut,
  });
}
async function hardware(
  { review, workerPin, verifyHardware, expectedChallenge },
  candidate,
) {
  check(
    typeof verifyHardware === "function" &&
      typeof expectedChallenge === "string" &&
      expectedChallenge.length === 64 &&
      review?.challenge === expectedChallenge &&
      review?.capsule?.evidence?.manifest?.model ===
        "qavvi/solana-tdx-wallet-v1",
    "A matching wallet TDX review and challenge are required.",
  );
  const r = await verifySolanaReview({
    review,
    workerPin,
    verifyHardware,
    candidate,
  });
  check(
    r.matches &&
      r.verified.hardwareVerified &&
      r.transfer.kind === "raydium-swap",
    "The hardware review does not match this swap.",
  );
  return r.verified;
}
// Each in-memory quote may authorize one signature. A caller must also
// atomically consume the challenge in its own store across processes.
const claimed = new WeakSet();
export async function authorizeDevnetPqSwap({
  quote,
  connection,
  review,
  workerPin,
  verifyHardware,
  expectedChallenge,
  publicKey,
  feePayer,
  confirm,
  consume,
  sign,
  fetch: fetcher = globalThis.fetch,
}) {
  check(
    quote &&
      !claimed.has(quote) &&
      [confirm, consume, sign].every((f) => typeof f === "function"),
    "Require fresh quote, explicit approval, challenge store and signer.",
  );
  const key = copyBytes(publicKey, 1312);
  const sender = deriveDevnetVector(key);
  const swap = quote.swap;
  check(
    swap?.sender === sender && feePayer !== sender && quote.feeRatePpm === 2500,
    "Quote owner or fee mismatch.",
  );
  const intent = terms(swap, address(feePayer));
  const message = Uint8Array.from(quote.message);
  const checked = await hardware(
    { review, workerPin, verifyHardware, expectedChallenge },
    message,
  );
  check(
    checked.issuedAt <= Date.now() + 15000 &&
      checked.expiresAt <= checked.issuedAt + 90000,
    "Invalid hardware approval window.",
  );
  const expiresAt = Math.min(quote.expiresAt, checked.expiresAt);
  function fresh() {
    check(
      Date.now() < expiresAt && equalBytes(quote.message, message),
      "Expired or modified swap quote.",
    );
  }
  fresh();
  await assertFreshDevnetQuote(quote, connection);
  const before = await state(key, quote.blockSlot, fetcher);
  const validUntil = quote.blockSlot + 90;
  check(before.slot < validUntil, "Expired slot window.");
  const plan = vectorPlan({
    publicKey: key,
    nonce: before.nonce,
    validUntil,
    feePayer,
    message,
  });
  fresh();
  if (
    (await confirm(
      Object.freeze({
        ...intent,
        expiresAt,
        validUntil,
        reviewId: checked.reviewId,
        network: "devnet",
        scheme: "ML-DSA-44",
      }),
    )) !== true
  )
    throw Error("Swap declined.");
  fresh();
  await assertFreshDevnetQuote(quote, connection);
  const current = await state(key, before.slot, fetcher);
  check(
    equalBytes(current.nonce, before.nonce) &&
      current.slot < validUntil &&
      !claimed.has(quote),
    "Vector nonce changed or expired.",
  );
  fresh();
  claimed.add(quote);
  check(
    (await consume(expectedChallenge, expiresAt)) === true,
    "Review already used.",
  );
  fresh();
  const sig = copyBytes(await sign(plan.payload.slice()), payloadSize);
  const v1 = plan.build(sig);
  fresh();
  const proof = Object.freeze({
    version,
    publicKey: encode(key),
    nonce: encode(before.nonce),
    validUntil,
    feePayer,
    policy: quote.policy,
    blockhash: swap.recentBlockhash,
  });
  return { message: v1, proof, expiresAt, terms: intent };
}
// Rebuild every byte of the v1 envelope, rather than trusting a display
// description, a server response or a parsed instruction summary.
export function inspectDevnetPqSwap({ proof, signedTransaction }) {
  const p = fields(proof, [
    "version",
    "publicKey",
    "nonce",
    "validUntil",
    "feePayer",
    "policy",
    "blockhash",
  ]);
  check(
    p.version === version &&
      signedTransaction instanceof Uint8Array &&
      signedTransaction.length <= 4096 &&
      signedTransaction.length >= 3000,
    "Invalid devnet proof.",
  );
  const bytes = Uint8Array.from(signedTransaction);
  const key = decode(p.publicKey, 1312),
    nonce = decode(p.nonce, 32);
  const policy = p.policy;
  const message = createSwapMessage({
    ...policy,
    recentBlockhash: p.blockhash,
    amountIn: policy.maxAmountIn,
    minimumAmountOut: policy.minAmountOut,
  });
  const swap = reviewSwap(message, policy);
  const intent = terms(swap, address(p.feePayer));
  const plan = vectorPlan({
    publicKey: key,
    nonce,
    validUntil: p.validUntil,
    feePayer: p.feePayer,
    message,
  });
  // The last instruction has sixteen account indices and 31 bytes of data.
  const sig = bytes.slice(-64 - 47 - payloadSize, -64 - 47);
  const full = attachDevnetFeeSignature({
    message: plan.build(sig),
    signature: bytes.slice(-64),
    feePayer: p.feePayer,
  });
  check(equalBytes(bytes, full), "Signed transaction does not match the swap.");
  return Object.freeze({
    ...intent,
    signature: bs58.encode(bytes.slice(-64)),
    validUntil: p.validUntil,
    scheme: "ML-DSA-44",
    network: "devnet",
    message,
  });
}
export async function verifyDevnetPqSwap({
  proof,
  signedTransaction,
  fetch: fetcher = globalThis.fetch,
  hardwareReview,
}) {
  const bytes = copyBytes(signedTransaction, 3112);
  const { validUntil, scheme, network, message, ...intent } =
    inspectDevnetPqSwap({ proof, signedTransaction: bytes });
  if (hardwareReview !== undefined) await hardware(hardwareReview, message);
  const settled = await verifyDevnetPqSwapSettlement({
    ...intent,
    signedTransaction: bytes,
    maxFeeLamports: "10000",
    fetch: fetcher,
  });
  check(settled.slot <= validUntil, "Settlement slot exceeds signed expiry.");
  return Object.freeze({
    ...settled,
    scheme,
    validUntil,
    hardwareVerified: hardwareReview !== undefined,
  });
}
