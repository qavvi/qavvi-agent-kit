// Mainnet read-only operator example. No ambient endpoints, fetch or signing.
import { authorityRpc } from "../../../src/capsules/authorities.js";
import { parseAuthorityLock, readAuthorityLock } from "../../../src/capsules/authority-lock.js";

const maxSlotSkew = 32;
const deadlineMs = 12_000;
const boundary = "Distinct hostnames do not guarantee independent providers or consensus.";

function endpoint(value) {
  if (typeof value !== "string" || value.length > 4096 || !/^https:\/\/[^\s#\\]+$/i.test(value))
    throw Error();
  const url = new URL(value);
  const host = url.hostname.replace(/\.+$/, "");
  if (url.username || url.password || !host) throw Error();
  return { host, href: url.href };
}

// Ask the same provider for the bank we actually observed, never its current tip.
async function blockTime(fetcher, url, slot, signal) {
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "getBlockTime", params: [slot] }),
    redirect: "error", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal,
  });
  const bytes = new Uint8Array(1024);
  if (response.status !== 200 || response.redirected || !response.body ||
      Number(response.headers.get("content-length")) > bytes.length) {
    await response.body?.cancel();
    throw Error();
  }
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || size + chunk.length > bytes.length) throw Error();
    bytes.set(chunk, size);
    size += chunk.length;
  }
  const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  if (reply?.jsonrpc !== "2.0" || reply.id !== id || Object.hasOwn(reply, "error") ||
      !Number.isSafeInteger(reply.result) || reply.result <= 0) throw Error();
  return reply.result;
}

function report(reason, observations = [], slotSkew = null) {
  return { matched: reason === "matched", reason, observations, slotSkew,
    consensusVerified: false, boundary };
}

// Both providers must independently match the trusted baseline. Agreement
// between two changed observations can never bless a replacement lock.
export async function corroborate({ text, sha256, endpoints, fetcher, signal } = {}) {
  let urls;
  try {
    if (typeof fetcher !== "function" || !Array.isArray(endpoints) || endpoints.length !== 2)
      throw Error();
    urls = [endpoint(endpoints[0]), endpoint(endpoints[1])];
    if (urls[0].host === urls[1].host) throw Error();
    parseAuthorityLock(text, { sha256 });
  } catch {
    return report("invalid-config");
  }

  const controller = new AbortController();
  const started = performance.now();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    stop.throwIfAborted();
    const aborted = new Promise((_, reject) =>
      stop.addEventListener("abort", () => reject(Error()), { once: true }));
    const reads = urls.map(async (url, index) => {
      const rpc = authorityRpc(fetcher, url.href, stop);
      const { check } = await readAuthorityLock(text, { sha256, rpc });
      const time = await blockTime(fetcher, url.href, check.slot, stop);
      return {
        position: index + 1, slot: check.slot, blockTime: time, lockMatched: check.matched,
        changes: check.changes.length, incomplete: check.incomplete.length,
      };
    });
    const observations = await Promise.race([Promise.all(reads), aborted]);
    if (stop.aborted || performance.now() - started >= deadlineMs) return report("unavailable");
    const [first, second] = observations;
    const skew = Math.abs(first.slot - second.slot);
    const now = Math.floor(Date.now() / 1000);
    const result = reason => report(reason, observations, skew);
    if (observations.some(row => row.blockTime < now - 120 || row.blockTime > now + 10))
      return result("stale");
    if (skew > maxSlotSkew) return result("slot-skew");
    if (skew === 0 && first.blockTime !== second.blockTime) return result("clock-conflict");
    if (observations.some(row => row.incomplete)) return result("incomplete");
    return result(observations.every(row => row.lockMatched) ? "matched" : "drift");
  } catch {
    // No raw responses, provider messages, URLs or abort reasons cross this boundary.
    return report("unavailable");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
