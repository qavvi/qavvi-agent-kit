#!/usr/bin/env node

const args = process.argv.slice(2);
if (
  args.length &&
  (args.length !== 2 ||
    args[0] !== "--limit" ||
    !/^(?:[1-9][0-9]?|100)$/.test(args[1]))
) {
  console.error("Usage: npm run private:direct -- [--limit 1]");
  process.exitCode = 2;
} else {
  try {
    const limit = Number(args[1] ?? 1);
    const apiKey = process.env.NEARAI_API_KEY;
    if (!apiKey) throw Error();
    const { createNearDirectClient } = await import("../src/near-direct.mjs");
    const { startRelay } = await import("../src/relay/http.mjs");
    const { nearDirectKey } = await import("../src/relay/key.mjs");
    const client = createNearDirectClient({ apiKey, maxCalls: limit });
    const key = await nearDirectKey();
    const server = await startRelay({
      key,
      port: 4110,
      limit,
      pinnedModel: client.model,
      async complete({ model, ...request }, signal) {
        if (model !== client.model) throw Error();
        const result = await client.chat(request, signal);
        const { text, finish, evidence, signature } = result;
        if (text.includes(key) || text.includes(apiKey)) throw Error();
        return {
          text,
          finish,
          receipt: { format: "qavvi.near-direct.v1", evidence, signature },
        };
      },
    });
    console.error("Direct GLM relay listening on http://127.0.0.1:4110/v1");
    console.error("Local app key file: ~/.qavvi/near-direct.key");
    console.error(
      "Paid NEAR attempt limit: " + limit + ". No automatic retries.",
    );
    for (const event of ["SIGINT", "SIGTERM"])
      process.once(event, () => {
        server.close();
        server.closeAllConnections();
      });
  } catch {
    console.error(
      "Direct relay unavailable. Check NEARAI_API_KEY, local key permissions and port 4110.",
    );
    process.exitCode = 1;
  }
}
