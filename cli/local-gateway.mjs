#!/usr/bin/env node
import { parseArgs } from "node:util";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { read } from "./studio-file.mjs";
import { gatewayKey } from "../src/relay/key.mjs";
import { startGateway, verifyGatewayReceipt } from "../src/relay/gateway.mjs";

function options(keys) {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: Object.fromEntries(
      keys.map((k) => [
        k,
        {
          type: k === "strict" ? "boolean" : "string",
          multiple: true,
        },
      ]),
    ),
  });
  if (Object.values(values).some((v) => v.length !== 1 || !v[0])) throw Error();
  return Object.fromEntries(Object.entries(values).map(([k, [v]]) => [k, v]));
}

async function approve({ endpoint, body, redactions }, signal) {
  const output = process.stderr;
  const input = process.stdin;
  if (!output.isTTY || !input.isTTY || signal.aborted) return false;
  const code = randomBytes(3).toString("hex");
  const reader = createInterface({ input, output, historySize: 0 });
  try {
    output.write(
      "\nReview the outgoing request on this device.\n" +
        "Destination " +
        endpoint +
        "\n" +
        "Masked details " +
        redactions +
        "\n" +
        body +
        "\n" +
        "The provider can read this JSON and may charge for the call.\n",
    );
    const line = await reader.question(
      "Type " + code + " within 45 seconds to send once. Enter cancels. ",
      { signal },
    );
    return line === code;
  } finally {
    reader.close();
  }
}

const command = process.argv[2];
if (command === "serve") {
  try {
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error();
    const { provider, model, strict } = options([
      "provider",
      "model",
      "strict",
    ]);
    if (!["openai", "anthropic", "gemini"].includes(provider)) throw Error();
    const key = await gatewayKey();
    if (key === process.env.QAVVI_LOCAL_KEY) throw Error();
    const { server, fingerprint, id } = await startGateway({
      key,
      provider,
      model,
      strict,
      approve,
      token: process.env["QAVVI_" + provider.toUpperCase() + "_KEY"],
      limit: Number(process.env.QAVVI_LOCAL_ATTEMPTS ?? 10),
    });
    console.error("Reviewed external API on http://127.0.0.1:4108/v1");
    console.error("Model " + id);
    console.error(
      process.env.QAVVI_GATEWAY_LOCAL_KEY
        ? "Using QAVVI_GATEWAY_LOCAL_KEY."
        : "Local client key in ~/.qavvi/gateway.key",
    );
    console.error("Local signing key fingerprint " + fingerprint);
    console.error(
      strict
        ? "Strict mode blocks every detection. All other requests require review."
        : "Review each masked prompt carefully. Detection can miss details.",
    );
    for (const event of ["SIGINT", "SIGTERM"]) {
      process.once(event, () => {
        server.close();
        server.closeAllConnections();
      });
    }
  } catch {
    console.error(
      "The gateway needs an interactive terminal, separate local and provider keys, a provider and a model. Check docs/local-gateway.md.",
    );
    process.exitCode = 1;
  }
} else if (command === "verify") {
  try {
    const { receipt, fingerprint, request, answer } = options([
      "receipt",
      "fingerprint",
      "request",
      "answer",
    ]);
    const evidence = verifyGatewayReceipt(
      await read(receipt, 16384),
      fingerprint,
      {
        request: request && (await read(request, 96 * 1024)),
        answer: answer && (await read(answer, 65536 * 3)),
      },
    );
    console.log(
      JSON.stringify(
        {
          localSignature: true,
          requestChecked: !!request,
          answerChecked: !!answer,
          ...evidence,
        },
        null,
        2,
      ),
    );
  } catch {
    console.error(
      "Could not verify this local gateway receipt with the supplied evidence.",
    );
    process.exitCode = 1;
  }
} else {
  console.error(
    "Use serve --provider PROVIDER --model MODEL [--strict] or verify --receipt FILE --fingerprint HEX [--request FILE] [--answer FILE].",
  );
  process.exitCode = 2;
}
