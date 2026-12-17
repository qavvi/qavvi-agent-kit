import { createHash } from "node:crypto";
import { Agent, request } from "node:https";

export const group = "X25519MLKEM768";

// Keep the challenge, inference, and receipt on the same connection where
// possible. Direct GLM workers have different TLS keys. Any fresh connection
// must match the serving quote again before we send even the HTTP headers.
export function hybridSession(signal, ca) {
  const agent = new Agent({
    keepAlive: true,
    maxSockets: 1,
    maxCachedSessions: 0,
  });
  return {
    close: () => agent.destroy(),
    send: (url, options) => hybridRequest(agent, signal, ca, url, options),
  };
}

function hybridRequest(agent, signal, ca, url, { limit, body, headers, pin }) {
  signal.throwIfAborted();
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw Error("Invalid TLS endpoint.");
  if (!pin && (body || headers)) throw Error("Missing worker identity.");

  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: body ? "POST" : "GET",
      agent,
      signal,
      ca,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ecdhCurve: group,
      ciphers: "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256",
    });
    const fail = () => {
      req.destroy();
      reject(Error("Could not verify the hybrid TLS connection or response."));
    };
    req.on("error", fail);
    req.once("socket", (socket) => {
      const send = () => {
        try {
          if (
            !socket.authorized ||
            socket.isSessionReused() ||
            socket.getProtocol() !== "TLSv1.3" ||
            socket.getEphemeralKeyInfo()?.name !== group
          )
            return fail();
          const spki = socket.getPeerX509Certificate().publicKey.export({
            format: "der",
            type: "spki",
          });
          const peerSpkiFingerprint = createHash("sha256")
            .update(spki)
            .digest("hex");
          if (pin !== undefined && pin !== peerSpkiFingerprint) return fail();

          req.once("response", (response) => {
            response.on("error", fail);
            const type = response.headers["content-type"] ?? "";
            if (
              response.statusCode !== 200 ||
              !/^application\/json(?:;|$)/i.test(type) ||
              Number(response.headers["content-length"]) > limit
            )
              return fail();
            const chunks = [];
            let length = 0;
            response.on("data", (chunk) => {
              length += chunk.length;
              if (length > limit) return fail();
              chunks.push(chunk);
            });
            response.once("end", () => {
              if (!response.complete || !length || length > limit)
                return fail();
              resolve({
                peerSpkiFingerprint,
                response: new Response(Buffer.concat(chunks), {
                  headers: { "content-type": "application/json" },
                }),
              });
            });
          });
          signal.throwIfAborted();
          req.setHeader("accept", "application/json");
          req.setHeader("accept-encoding", "identity");
          for (const [name, value] of Object.entries(headers ?? {}))
            req.setHeader(name, value);
          req.end(body);
        } catch {
          fail();
        }
      };
      if (req.reusedSocket) send();
      else socket.once("secureConnect", send);
    });
  });
}
