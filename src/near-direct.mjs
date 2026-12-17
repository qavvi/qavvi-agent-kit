import { z } from "zod";
import {
  createGpuEvidenceVerifier,
  DirectAttestationClient,
  prepareE2eeChatRequest,
  verifyDirectModelAttestations,
  verifyDirectModelResponse,
} from "@nearai/inference-sdk/node";
import { gpuId as model } from "../review/shared/gpu-models.js";
import {
  checkPins,
  verifyGpuEvidence,
} from "../review/src/confidential/pins.js";
import { directChat, maxBody, prepareChat } from "./relay/chat.mjs";
import { group, hybridSession } from "./relay/hybrid-tls.mjs";

// Direct endpoints need their own enrollment. Bind ONLY the actual serving
// worker and its TLS key. A gateway's multi-worker routing policy does not apply.
const baseUrl = "https://glm-5-3-flash.completions.near.ai/v1/";
const signer =
  "5a0210f2442c79355784f9de021985429561da5bacc3a4424b01ac52b7e0caff";
const config = z.strictObject({
  maxCalls: z.number().int().min(1).max(100),
  apiKey: z
    .string()
    .regex(/^sk-[!-~]{8,512}$/)
    .optional(),
});

function ensure(ok) {
  if (!ok) throw Error("Unverified direct session.");
}

async function inspect(signal, send) {
  // The SDK's public direct helper currently disables SPKI binding by
  // default. Request it explicitly and require the actual serving quote.
  class Evidence extends DirectAttestationClient {
    requestAttestation(request, capture) {
      const url = new URL(request.url);
      ensure(
        capture && url.origin + url.pathname === baseUrl + "attestation/report",
      );
      ensure(url.searchParams.get("include_tls_fingerprint") === "true");
      return send(url, { limit: 3500000 });
    }
  }
  const fetched = await new Evidence({
    baseUrl,
  }).fetchModelAttestationsWithOptions({
    signingAlgo: "ed25519",
    includeSpkiFingerprint: true,
  });
  const { tlsBinding, servingAttestation: worker } =
    await verifyDirectModelAttestations({
      ...fetched,
      policy: { acceptedTcbStatuses: ["UpToDate"], gpuEvidence: "required" },
      verifiers: {
        deployment: (d) => checkPins(d, "model", model),
        gpuEvidence: verifyGpuEvidence(createGpuEvidenceVerifier(), signal),
      },
    });
  signal.throwIfAborted();
  ensure(
    tlsBinding.kind === "attested" &&
      /^[0-9a-f]{64}$/.test(tlsBinding.spkiFingerprint) &&
      tlsBinding.spkiFingerprint === worker.spkiFingerprint &&
      worker.modelName === model &&
      worker.signer.signingAlgo === "ed25519" &&
      worker.signingPublicKey === signer &&
      worker.tcbStatus === "UpToDate" &&
      worker.gpuEvidence === "verified" &&
      worker.deploymentProvenance === "verified",
  );
  return {
    worker,
    evidence: {
      model,
      verifiedAt: Date.now(),
      tls: "TLSv1.3",
      group,
      spkiFingerprint: worker.spkiFingerprint,
      composeHash: worker.deployment.runtimeMeasurements.composeHash,
      signingPublicKey: signer,
    },
  };
}

async function complete(input, apiKey, signal, send) {
  const { worker, evidence } = await inspect(signal, send);
  const url = new URL("chat/completions", baseUrl);
  const prepared = await prepareE2eeChatRequest({
    request: new Request(url, {
      method: "POST",
      body: JSON.stringify({ ...input, stream: false }),
      headers: { "content-type": "application/json" },
      signal,
    }),
    modelKey: { signingAlgo: "ed25519", publicKey: signer },
    version: 4,
  });
  const requestBody = Buffer.from(await prepared.request.arrayBuffer());
  const envelope = JSON.parse(requestBody);
  const headers = prepared.request.headers;
  ensure(
    envelope.model === model &&
      envelope.stream === false &&
      Object.keys(envelope).length === 3 &&
      typeof envelope.encrypted_request === "string" &&
      /^[0-9a-f]{656,}$/.test(envelope.encrypted_request) &&
      headers.get("x-encryption-version") === "4" &&
      headers.get("x-no-aliasing") === "true" &&
      headers.get("x-model-pub-key") === signer,
  );
  const pin = evidence.spkiFingerprint;
  const authorization = "Bearer " + apiKey;
  const { response } = await send(url, {
    pin,
    limit: 1100000,
    headers: { ...Object.fromEntries(headers), authorization },
    body: requestBody,
  });
  const responseBody = Buffer.from(await response.clone().arrayBuffer());
  const { id } = JSON.parse(responseBody);
  ensure(typeof id === "string" && /^[a-zA-Z0-9_-]{8,180}$/.test(id));

  // Fetch once from the same pinned endpoint. Verify the provider's signature
  // over BOTH encrypted bodies before exposing any decrypted text.
  class Receipt extends DirectAttestationClient {
    async requestApi(request) {
      const target = new URL(request.url);
      ensure(
        target.href === baseUrl + "signature/" + id + "?signing_algo=ed25519",
      );
      return (
        await send(target, {
          pin,
          limit: 16384,
          headers: { authorization },
        })
      ).response;
    }
  }
  const signature = await new Receipt({ baseUrl }).fetchCompletionSignature({
    completionId: id,
    signingAlgo: "ed25519",
  });
  verifyDirectModelResponse({
    requestBody,
    responseBody,
    signature,
    attestations: [worker],
  });
  const result = await (await prepared.decryptResponse(response)).json();
  const choice = result.choices?.[0];
  const text = choice?.message?.content;
  ensure(
    result.id === id &&
      result.model === model &&
      result.choices?.length === 1 &&
      ["stop", "length"].includes(choice.finish_reason) &&
      typeof text === "string" &&
      text.trim() &&
      text.length <= 65536,
  );
  signal.throwIfAborted();
  return { text, finish: choice.finish_reason, evidence, signature };
}

export function createNearDirectClient(options) {
  const parsed = config.safeParse(options);
  if (!parsed.success)
    throw TypeError("Use a bounded maxCalls and an optional NEAR Cloud key.");
  const { apiKey, maxCalls } = parsed.data;
  let remaining = maxCalls;
  let busy = false;
  async function run(input, callerSignal) {
    if (busy) throw Error("Direct session already in progress.");
    if (input && !apiKey)
      throw Error("Direct inference requires a NEAR Cloud key.");
    if (input && !remaining) throw Error("Direct call limit reached.");
    const deadline = AbortSignal.timeout(100000);
    const signal =
      callerSignal === undefined
        ? deadline
        : AbortSignal.any([deadline, callerSignal]);
    if (signal.aborted && callerSignal?.aborted)
      throw Error("Direct call cancelled.");
    busy = true;
    if (input) remaining--;
    const session = hybridSession(signal);
    try {
      if (!input) return (await inspect(signal, session.send)).evidence;
      return await complete(input, apiKey, signal, session.send);
    } catch {
      throw Error(
        input
          ? "No verified direct reply. Check the worker and your quota before retrying."
          : "Could not verify the direct GPU and hybrid TLS. Use Node 24.22.1 or a newer runtime with TLS group reporting.",
      );
    } finally {
      session.close();
      busy = false;
    }
  }
  return Object.freeze({
    model,
    get remaining() {
      return remaining;
    },
    verify: () => run(),
    async chat(input, signal) {
      const body = directChat.safeParse(input);
      if (
        !body.success ||
        (apiKey &&
          body.data.messages.some(({ content }) => content.includes(apiKey))) ||
        Buffer.byteLength(JSON.stringify(body.data)) > maxBody
      )
        throw TypeError(
          "Expected bounded text messages and supported chat settings.",
        );
      return run(prepareChat({ ...body.data, model }), signal);
    },
  });
}
