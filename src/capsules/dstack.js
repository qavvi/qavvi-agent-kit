import http from "node:http";
import { parseGuestQuote } from "./tdx.js";

// Dstack v0 returns the raw quote plus auxiliary data such as its event log.
// Only the quote crosses the worker boundary. Never accept a caller URL,
// simulator endpoint, or a remote fallback when the local agent is missing.
const maxResponse = 1024 * 1024;
function getQuote(reportData) {
  const body = JSON.stringify({ report_data: reportData });
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath: "/var/run/dstack.sock",
        path: "/GetQuote",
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

export async function quoteDstack(reportData) {
  if (!(reportData instanceof Uint8Array) || reportData.byteLength !== 64)
    throw Error("TDX REPORTDATA must contain exactly 64 bytes.");
  const expected = Buffer.from(reportData);
  const hex = expected.toString("hex");
  try {
    const body = await getQuote(hex);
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
    return parseGuestQuote(Buffer.from(result.quote, "hex"), expected);
  } catch {
    throw Error(
      "Could not obtain a matching Intel TDX quote from the local Dstack guest agent.",
    );
  }
}
