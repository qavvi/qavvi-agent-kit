// Devnet evidence only. No wallet, signature requests, simulation or broadcast.
import { randomBytes } from "node:crypto";
import { constants, open, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import dcap from "@phala/dcap-qvl";
import {
  decryptSolanaReview,
  encryptedReviewVersion,
} from "../src/capsules/archive.js";
import { capsuleHttpTransport } from "../src/capsules/http.js";
import {
  inspectDevnetPqSwap,
  verifyDevnetPqSwap,
} from "../src/capsules/pq-swap.js";
import {
  createSolanaReview,
  verifySolanaReview,
} from "../src/capsules/review.js";
import { reviewSolanaTransaction } from "../src/capsules/solana.js";
import { createTdxVerifier } from "../src/capsules/tdx.js";
import { fields } from "../src/capsules/wire.js";

const workerPin =
  "eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3";
const published =
  "5LsZ8yMzYQd2ATvfKGVyVejU62CWp8YCAcYhHKLeiZcbh2Wy2hMy5ja1UkBjA4jgC8y7U878nAUpuLKDgXUmtkQf";
const usage = [
  "node cli/match-swap.mjs --recheck-published [--settlement]",
  "node cli/match-swap.mjs swap.json review.json record.json [--passphrase-file file] [--settlement]",
  "Recheck requests a NEW hardware review of the historical swap. Saved files never go to the worker.",
  "Both modes fetch Intel collateral. Only --settlement sends the public signature to Solana devnet.",
].join("\n");

export function parseMatch(args) {
  const settlement = args.at(-1) === "--settlement";
  const parts = settlement ? args.slice(0, -1) : args;
  if (parts.length === 1 && parts[0] === "--recheck-published")
    return { recheck: true, settlement };
  const [swap, review, record, flag, passFile] = parts;
  if (
    (parts.length !== 3 &&
      !(parts.length === 5 && flag === "--passphrase-file")) ||
    [swap, review, record, ...(flag ? [passFile] : [])].some(
      (p) => !p || p.startsWith("-"),
    )
  )
    throw Error(usage);
  return { swap, review, record, passFile, settlement, recheck: false };
}

// Read only regular files and cap the actual bytes read. Keep private evidence
// and the independent application record out of process arguments and stdout.
async function localText(path, limit, secret = true) {
  if (secret && (!constants.O_NOFOLLOW || !process.getuid)) throw Error();
  const f = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stat = await f.stat();
    if (
      !stat.isFile() ||
      !stat.size ||
      stat.size > limit ||
      (secret &&
        (stat.uid !== process.getuid() ||
          ![0o400, 0o600].includes(stat.mode & 0o7777)))
    )
      throw Error();
    const buf = Buffer.alloc(stat.size + 1);
    try {
      const { bytesRead } = await f.read(buf);
      if (bytesRead !== stat.size) throw Error();
      return new TextDecoder("utf-8", { fatal: true }).decode(
        buf.subarray(0, bytesRead),
      );
    } finally {
      buf.fill(0);
    }
  } finally {
    await f.close();
  }
}

export function readSwap(data) {
  const { proof, signedTransaction } = fields(data, [
    "proof",
    "signedTransaction",
  ]);
  if (
    typeof signedTransaction !== "string" ||
    signedTransaction.length !== 4152
  )
    throw Error();
  const bytes = Buffer.from(signedTransaction, "base64");
  if (bytes.length !== 3112 || bytes.toString("base64") !== signedTransaction)
    throw Error();
  return { proof, signedTransaction: Uint8Array.from(bytes) };
}

export async function pinnedWorker() {
  const file = new URL(
    "../docs/tdx/qavvi-tdx-measurements-" + workerPin + ".json",
    import.meta.url,
  );
  const measurements = JSON.parse(await readFile(file, "utf8"));
  return { workerPin, verifyHardware: createTdxVerifier({ measurements }) };
}

// Never send a user-provided file for a new review. Only this pinned, already
// public transaction is eligible. This does not reconstruct a pre-sign check.
export async function recheckPublished(trust) {
  const path = new URL(
    "../examples/solana/devnet-ml-dsa-swap.json",
    import.meta.url,
  );
  const swap = readSwap(JSON.parse(await localText(path, 16384, false)));
  const { signature, message } = inspectDevnetPqSwap(swap);
  if (signature !== published) throw Error();
  const challenge = randomBytes(32).toString("hex");
  const context = { ...trust, message, policy: swap.proof.policy, challenge };
  const disclosure = await reviewSolanaTransaction({
    ...context,
    walletPolicy: true,
    transport: capsuleHttpTransport({
      url: "https://qavvi.xyz/api/solana/v1/tdx",
    }),
  });
  const review = await createSolanaReview({ ...context, ...disclosure });
  return {
    swap,
    review,
    record: {
      signature,
      challenge,
      reviewId: review.capsule.evidence.receipt.id,
    },
  };
}

async function fromFiles(options, trust) {
  const swap = readSwap(
    JSON.parse(await localText(options.swap, 16384, false)),
  );
  const record = JSON.parse(await localText(options.record, 1024));
  const file = JSON.parse(await localText(options.review, 98304));
  const locked = file?.version === encryptedReviewVersion;
  if (locked !== Boolean(options.passFile)) throw Error();
  const review = locked
    ? await decryptSolanaReview({
        ...trust,
        archive: file,
        passphrase: (await localText(options.passFile, 4098)).replace(
          /\r?\n$/,
          "",
        ),
      })
    : file;
  return { swap, review, record };
}

export async function matchSwap(
  input,
  trust,
  settlement,
  fetcher = globalThis.fetch,
) {
  const { swap, review, record } = structuredClone(input);
  const { signature, challenge, reviewId } = fields(record, [
    "signature",
    "challenge",
    "reviewId",
  ]);
  const inspected = inspectDevnetPqSwap(swap);
  if (
    signature !== inspected.signature ||
    typeof challenge !== "string" ||
    !/^[0-9a-f]{64}$/.test(challenge) ||
    review.challenge !== challenge ||
    review.capsule.evidence.receipt.id !== reviewId ||
    review.capsule.evidence.manifest.model !== "qavvi/solana-tdx-wallet-v1" ||
    !isDeepStrictEqual(review.policy, swap.proof.policy)
  )
    throw Error();
  const hardwareReview = { ...trust, review, expectedChallenge: challenge };
  const result = {
    network: "solana:devnet",
    vectorSignature: inspected.scheme,
    feeSignature: "Ed25519",
    reviewSignature: "ML-DSA-65",
    innerSwapMatches: true,
    reviewIssuedAt: new Date(
      review.capsule.evidence.receipt.issuedAt,
    ).toISOString(),
    preSigningOrderProven: false,
    authorizesSigning: false,
    settlementChecked: false,
  };
  if (settlement) {
    // The SDK authenticates the hardware review against this exact message
    // before looking up the public transaction ID or checking token movements.
    const verified = await verifyDevnetPqSwap({
      ...swap,
      hardwareReview,
      fetch: fetcher,
    });
    if (!verified.hardwareVerified) throw Error();
    return { ...result, settlementChecked: true, slot: verified.slot };
  }
  const check = await verifySolanaReview({
    ...trust,
    review,
    candidate: inspected.message,
  });
  if (
    !check.matches ||
    !check.verified.hardwareVerified ||
    check.transfer.kind !== "raydium-swap"
  )
    throw Error();
  return result;
}

async function main(args) {
  let stage = usage;
  try {
    const options = parseMatch(args);
    stage = "Cannot load the pinned worker measurements.";
    const trust = await pinnedWorker();
    stage = options.recheck
      ? "Could not obtain a new TDX review for the published swap."
      : "Cannot open evidence. Check the file formats, owner-only permissions and passphrase.";
    const bundle = options.recheck
      ? await recheckPublished(trust)
      : await fromFiles(options, trust);
    stage =
      "Could not match the signed swap, TDX review and record." +
      (options.settlement
        ? " Check devnet finality and RPC availability too."
        : "");
    const result = await matchSwap(bundle, trust, options.settlement);
    // Display measurements from the authenticated quote, never from a status
    // endpoint. All configured RTMRs and MRTD were checked by the verifier.
    const raw = Buffer.from(bundle.review.capsule.attestation.quote, "base64");
    const td = dcap.Quote.parse(raw).report.asTd10();
    console.log(
      JSON.stringify(
        {
          reviewSource: options.recheck
            ? "new-retrospective-review"
            : "saved-review",
          ...result,
          hardware: "Intel TDX",
          workerFingerprint: trust.workerPin,
          mrTd: Buffer.from(td.mrTd).toString("hex"),
          rtMr3: Buffer.from(td.rtMr3).toString("hex"),
        },
        null,
        2,
      ),
    );
  } catch {
    console.error(stage);
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2));
