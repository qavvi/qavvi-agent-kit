// Default mode sends only a public challenge. --chat opts into one billed request.
import { createNearDirectClient } from "qavvi-agent-kit/near-direct";

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--chat"))
  throw Error("Usage: node examples/near-direct.mjs [--chat]");
const chat = args[0] === "--chat";
const client = createNearDirectClient({
  maxCalls: 1,
  apiKey: chat ? process.env.NEARAI_API_KEY : undefined,
});
if (chat) {
  const result = await client.chat({
    messages: [{ role: "user", content: "Reply with only the word moss." }],
    max_tokens: 128,
    temperature: 0,
  });
  // Never echo provider-controlled output into the terminal.
  console.log(
    JSON.stringify(
      {
        ...result.evidence,
        signature: result.signature.kind,
        replyMatches: result.text.trim().toLowerCase() === "moss",
        finish: result.finish,
      },
      null,
      2,
    ),
  );
} else {
  console.log(JSON.stringify(await client.verify(), null, 2));
}
