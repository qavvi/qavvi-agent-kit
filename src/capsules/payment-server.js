// Node-only package export. Keys never belong in a browser bundle, React
// component, wallet, project URL, public RPC or hardware collateral request.
import { reviewPayment } from "./payment-guard.js";

import { reviewUsdcPayment } from "./usdc-guard.js";

const attest = "https://qavvi.xyz/api/solana/v1/tdx/attest";
const review = "https://qavvi.xyz/api/solana/v1/tdx/review";

export async function reviewProjectPayment(options, apiKey) {
  return reviewPayment(options, projectTransport(apiKey));
}

export async function reviewProjectUsdcPayment(options, apiKey) {
  return reviewUsdcPayment(options, projectTransport(apiKey));
}

function projectTransport(apiKey) {
  if (typeof apiKey !== "string" || !/^qv_project_[0-9a-f]{64}$/.test(apiKey))
    throw Error("A Qavvi project key with review access is required.");
  const send = globalThis.fetch;
  return (url, init) => {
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
  };
}
