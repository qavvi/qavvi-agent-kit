// Internal second opinion only. The trusted server must supply the original
// checkout and the successful result of its fixed mainnet verifier together.
// Never accept a client-provided verification result or grant credit here.
import { isDeepStrictEqual } from "node:util";
import { compareSolanaMessage } from "./compare.js";
import { mainnetGenesis } from "./devnet-rpc.js";
import { paymentTerms } from "./payment-terms.js";
import { cloneExecutionRecord } from "./readiness-archive.js";
import { checkFinalizedRecord, signedCandidate } from "./settlement-record.js";
import { usdcTerms } from "./usdc-terms.js";
import { amount, fields } from "./wire.js";

const stop = (state) => Object.freeze({ state, authorizesCredit: false });

// Bind every public fact before making the first read. Only immutable scalars
// and freshly decoded data survive the asynchronous boundary.
function bind(input) {
  const { asset, payment, verified } = fields(input, ["asset", "payment", "verified"]);
  const sol = asset === "SOL";
  if (!sol && asset !== "USDC") throw Error();
  const units = sol ? "lamports" : "amount";
  const intent = fields(payment, [
    "review", "expectedMessage", "expectedSignature", "expectedChallenge",
    "sender", "recipient", units, "maxFeeLamports",
  ]);
  const { expectedMessage, expectedChallenge, sender, recipient, expectedSignature } = intent;
  if (!(expectedMessage instanceof Uint8Array) || !(expectedMessage.buffer instanceof ArrayBuffer))
    throw Error();
  const feeCap = amount(intent.maxFeeLamports);
  const terms = sol ? paymentTerms : usdcTerms;
  const { message, policy, transfer } = terms(
    expectedMessage, expectedChallenge, sender, recipient, intent[units],
  );
  const review = fields(intent.review, [
    "version", "message", "challenge", "opening", "policy", "capsule",
  ]);
  const capsule = fields(review.capsule, ["version", "evidence", "binding", "attestation"]);
  if (
    review.version !== "qavvi-private-solana-review-v1" ||
    typeof review.opening !== "string" || !/^[0-9a-f]{64}$/.test(review.opening) ||
    capsule.version !== "qavvi-solana-capsule-v2" ||
    !capsule.evidence || !capsule.binding || !capsule.attestation ||
    review.challenge !== expectedChallenge ||
    review.message !== btoa(String.fromCharCode(...message)) ||
    !isDeepStrictEqual(fields(review.policy, Object.keys(policy)), policy)
  )
    throw Error();

  const details = sol
    ? { kind: "sol-transfer", sender, recipient, lamports: transfer.lamports }
    : {
        kind: "spl-transfer", sender, recipient, amount: transfer.amount,
        source: transfer.source, destination: transfer.destination,
        mint: policy.mint, decimals: policy.decimals,
      };
  const { slot, fee, signature, network, hardwareVerified, ...facts } = fields(verified, [
    "slot", "fee", "signature", "network", "hardwareVerified", ...Object.keys(details),
  ]);
  if (
    network !== "mainnet-beta" || hardwareVerified !== true ||
    signature !== expectedSignature || !isDeepStrictEqual(details, facts) ||
    !Number.isSafeInteger(slot) || slot <= 0 ||
    !Number.isSafeInteger(fee) || fee <= 0 || BigInt(fee) > feeCap
  )
    throw Error();
  const candidate = signedCandidate(signature, review.message);
  const checked = compareSolanaMessage({ policy, message, candidate, format: "transaction" });
  if (!checked.matches || checked.signature !== "verified") throw Error();
  return { asset, signature, transfer, candidate, feeCap, facts: { details, slot, fee } };
}

// The trusted reader handles the endpoint, envelope and response size. Do
// not let a slow reader hold the order indefinitely, even if it ignores abort.
async function observe(read, method, params) {
  const controller = new AbortController();
  const started = performance.now();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Error());
    }, 10_000);
  });
  try {
    const value = await Promise.race([read(method, params, { signal: controller.signal }), timeout]);
    if (controller.signal.aborted || performance.now() - started >= 10_000) throw Error();
    return value;
  } finally {
    clearTimeout(timer);
  }
}

export function createSettlementWitness(config) {
  let read;
  try {
    const settings = fields(config, ["origin", "read"]);
    if (typeof settings.origin !== "string" || settings.origin.length > 4096) throw Error();
    const origin = new URL(settings.origin);
    const host = origin.hostname.replace(/\.+$/, "");
    if (
      origin.protocol !== "https:" || origin.origin !== settings.origin || !host ||
      ["api.mainnet.solana.com", "api.mainnet-beta.solana.com"].includes(host) ||
      typeof settings.read !== "function"
    )
      throw Error();
    read = settings.read;
  } catch {
    throw Error("Configure a separate HTTPS mainnet reader on the server.");
  }

  return async function witness(input) {
    let checked;
    try {
      checked = bind(input);
    } catch {
      return stop("disagreement");
    }
    let confirmed;
    try {
      if ((await observe(read, "getGenesisHash", [])) !== mainnetGenesis)
        return stop("disagreement");
      confirmed = await observe(read, "getTransaction", [
        checked.signature,
        { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 },
      ]);
      if (confirmed == null) return stop("secondary_unavailable");
    } catch {
      return stop("secondary_unavailable");
    }
    try {
      const facts = checkFinalizedRecord(
        cloneExecutionRecord(confirmed), checked.candidate, checked.transfer, checked.feeCap,
      );
      if (!isDeepStrictEqual(facts, checked.facts)) return stop("disagreement");
      return Object.freeze({
        state: "matched",
        asset: checked.asset,
        slot: facts.slot,
        feeLamports: String(facts.fee),
        authorizesCredit: false,
      });
    } catch {
      return stop("disagreement");
    }
  };
}
