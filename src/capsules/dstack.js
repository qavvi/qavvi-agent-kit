import http from "node:http";
import { createHash } from "node:crypto";
import { parseGuestQuote } from "./tdx.js";

// Dstack v0 returns the raw quote plus auxiliary data such as its event log.
// Only the quote crosses the review boundary. Never accept a caller URL,
// simulator endpoint, or a remote fallback when the local agent is missing.
const maxResponse = 1024 * 1024;
function guestAgent(path, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath: "/var/run/dstack.sock",
        path,
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(8000),
        headers: {
          host: "localhost",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        function refuse() {
          res.destroy();
          reject(Error());
        }
        res.on("error", reject);
        if (
          res.statusCode !== 200 ||
          res.headers["content-encoding"] ||
          Number(res.headers["content-length"]) > maxResponse
        )
          return refuse();
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxResponse) return refuse();
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (!res.complete) return refuse();
          resolve(Buffer.concat(chunks));
        });
      },
    );
    request.on("error", reject);
    request.on("upgrade", (_, socket) => {
      socket.destroy();
      reject(Error());
    });
    request.end(body);
  });
}

async function boundQuote(reportData) {
  if (!(reportData instanceof Uint8Array) || reportData.byteLength !== 64)
    throw Error("TDX REPORTDATA must contain exactly 64 bytes.");
  const expected = Buffer.from(reportData);
  const hex = expected.toString("hex");
  try {
    const body = await guestAgent("/GetQuote", { report_data: hex });
    const result = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body),
    );
    if (
      !result ||
      Object.hasOwn(result, "error") ||
      (Object.hasOwn(result, "report_data") && result.report_data !== hex) ||
      typeof result.quote !== "string" ||
      !result.quote.length ||
      result.quote.length > 32768 ||
      result.quote.length % 2 ||
      !/^[0-9a-fA-F]+$/.test(result.quote)
    )
      throw Error();
    const quote = parseGuestQuote(Buffer.from(result.quote, "hex"), expected);
    return { quote, hex, result };
  } catch {
    throw Error(
      "Could not obtain a matching Intel TDX quote from the local Dstack guest agent.",
    );
  }
}

export async function quoteDstack(reportData) {
  return (await boundQuote(reportData)).quote;
}

// This separate domain cannot attest an arbitrary key or a Capsule manifest.
// The enrollment-only guest has no transaction keys and accepts no reviews.
export async function enrollDstack(nonce) {
  if (typeof nonce !== "string" || !/^[a-f0-9]{128}$/.test(nonce))
    throw Error("Invalid TDX enrollment challenge.");
  const report = createHash("sha512")
    .update("qavvi/capsule-dstack-enroll-v1\0")
    .update(Buffer.from(nonce, "hex"))
    .digest();
  const { quote, hex, result } = await boundQuote(report);
  if (
    typeof result.event_log !== "string" ||
    !result.event_log ||
    typeof result.vm_config !== "string" ||
    !result.vm_config
  )
    throw Error("Missing Dstack evidence.");
  const info = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      await guestAgent("/Info", {}),
    ),
  );
  if (
    !info ||
    Object.hasOwn(info, "error") ||
    typeof info.tcb_info !== "string"
  )
    throw Error("Missing Dstack TCB.");
  const compose = JSON.parse(info.tcb_info)?.app_compose;
  if (typeof compose !== "string" || !compose || compose.length > 64 * 1024)
    throw Error("Missing Dstack app compose.");
  return {
    app_compose: compose,
    quote: quote.toString("hex"),
    report_data: hex,
    event_log: result.event_log,
    vm_config: result.vm_config,
  };
}
