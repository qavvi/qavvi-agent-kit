// Both pins come from this SDK release. No operator, checkout or review
// response can select a different image, key, transport or verification root.
import measurements from "../../docs/tdx/qavvi-tdx-measurements-eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3.json" with { type: "json" };
import { createTdxVerifier } from "./tdx-verify.js";
import { capsuleHttpTransport } from "./http.js";

const workerPin =
  "eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3";
const endpoint = "https://qavvi.xyz/api/solana/v1/tdx";
const pinned = Object.freeze({ ...measurements });

export function paymentTransport(fetcher) {
  return capsuleHttpTransport({ url: endpoint, fetch: fetcher });
}

// Public verification data only. The verifier checks Intel's certificate
// chain, validity periods and revocation data on every quote, even on reuse.
export async function paymentCollateralBytes() {
  // Wallet's CSP allows same-origin collateral only. Never derive this
  // destination from an arbitrary embedding page or evidence record.
  const url =
    globalThis.location?.origin === "https://wallet.qavvi.xyz"
      ? "https://wallet.qavvi.xyz/api/solana/v1/tdx/collateral"
      : endpoint + "/collateral";
  const response = await fetch(url, {
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const buffer = new Uint8Array(512 * 1024);
  const reader = response.body?.getReader();
  if (!reader) throw Error("Missing Intel verification data.");
  let size = 0;
  try {
    if (
      response.status !== 200 ||
      response.redirected ||
      !/^application\/json(?:\s*;|$)/i.test(
        response.headers.get("content-type") ?? "",
      ) ||
      Number(response.headers.get("content-length")) > buffer.length
    )
      throw Error("Invalid Intel verification response.");
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array) || size + value.length > buffer.length)
        throw Error("Oversized Intel verification data.");
      buffer.set(value, size);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return buffer.slice(0, size);
}

async function collateral() {
  return JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(await paymentCollateralBytes()),
  );
}

export function paymentTrust() {
  return pinnedPaymentTrust(collateral);
}

export function pinnedPaymentTrust(loadCollateral) {
  // A single review may check the same attestation several times. Keep
  // verification data local to that operation, never a global success flag.
  let evidence;
  return {
    workerPin,
    verifyHardware: createTdxVerifier({
      measurements: pinned,
      loadCollateral: () => (evidence ??= loadCollateral()),
    }),
  };
}
