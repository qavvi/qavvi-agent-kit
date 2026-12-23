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

// Shared by the one-shot collector. Return snapshots only to explicit callers.
export function fresh(time, now = Math.floor(Date.now() / 1000)) {
  return Number.isSafeInteger(time) && time >= now - 120 && time <= now + 10;
}

export async function readPinnedSnapshots(
  { text, sha256, endpoints, fetcher, minContextSlot, signal } = {}, count,
) {
  let urls;
  try {
    if (![1, 2].includes(count) || typeof fetcher !== "function" ||
        !Array.isArray(endpoints) || endpoints.length !== count ||
        (minContextSlot !== undefined && (!Number.isSafeInteger(minContextSlot) || minContextSlot <= 0)))
      throw Error();
    urls = Array.from({ length: count }, (_, i) => endpoint(endpoints[i]));
    if (count === 2 && urls[0].host === urls[1].host) throw Error();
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
      const { check, reads } = await readAuthorityLock(text, { sha256, rpc, minContextSlot });
      const time = await blockTime(fetcher, url.href, check.slot, stop);
      return {
        snapshots: reads.map(row => row.snapshot),
        position: index + 1, slot: check.slot, blockTime: time, lockMatched: check.matched,
        changes: check.changes.length, incomplete: check.incomplete.length,
      };
    });
    const observations = await Promise.race([Promise.all(reads), aborted]);
    if (stop.aborted || performance.now() - started >= deadlineMs) return report("unavailable");
    return { observations };
  } catch {
    // No raw responses, provider messages, URLs or abort reasons cross this boundary.
    return report("unavailable");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

// Both providers must independently match the trusted baseline. Agreement
// between two changed observations can never bless a replacement lock.
export async function corroborate(options) {
  const result = await readPinnedSnapshots(options, 2);
  if (result.reason) return result;
  const observations = result.observations.map(({ snapshots, ...row }) => row);
  const [first, second] = observations;
  const skew = Math.abs(first.slot - second.slot);
  const now = Math.floor(Date.now() / 1000);
  const finish = reason => report(reason, observations, skew);
  if (observations.some(row => !fresh(row.blockTime, now)))
    return finish("stale");
  if (skew > maxSlotSkew) return finish("slot-skew");
  if (skew === 0 && first.blockTime !== second.blockTime) return finish("clock-conflict");
  if (observations.some(row => row.incomplete)) return finish("incomplete");
  return finish(observations.every(row => row.lockMatched) ? "matched" : "drift");
}
