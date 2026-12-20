// Node-only package export. Keys never belong in a browser bundle, React
// component, wallet, project URL, public RPC or hardware collateral request.
import { reviewPayment } from "./payment-guard.js";

const attest = "https://qavvi.xyz/api/solana/v1/tdx/attest";
const review = "https://qavvi.xyz/api/solana/v1/tdx/review";

export async function reviewProjectPayment(options, apiKey) {
  if (typeof apiKey !== "string" || !/^qv_project_[0-9a-f]{64}$/.test(apiKey))
    throw Error("A Qavvi project key with review access is required.");
  const send = globalThis.fetch;
  return reviewPayment(options, (url, init) => {
    if (
      (url !== attest && url !== review) ||
      init?.method !== "POST" ||
      init.redirect !== "error" ||
      init.credentials !== "omit"
    )
      throw Error("Invalid Qavvi project request.");
    return send(url, {
      ...init,
      headers: { ...init.headers, "X-Qavvi-Key": apiKey },
    });
  });
}
