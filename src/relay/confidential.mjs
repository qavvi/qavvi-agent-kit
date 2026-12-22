import { createGpuEvidenceVerifier } from "@nearai/inference-sdk";
import { AttestationClient, InferenceClient } from "@nearai/inference-sdk/node";
import {
  checkPins,
  checkWorkerSet,
  verifyGpuEvidence,
} from "../../review/src/confidential/pins.js";
import { createGpuReceipt } from "../../review/src/confidential/receipt.js";
import { gpuId, getGpuModel } from "../../review/shared/gpu-models.js";
import { base, MossAccessError, privateTransport } from "./wire.mjs";

// NEAR 0.5.0 exposes these protected hooks for Node. HTTPS terminates at
// Qavvi, so binding the gateway TDX quote to Qavvi's certificate would fail.
// We still require a fresh nonce, pinned deployments and signed GPU evidence.
function createClient(wire, model, signal) {
  class Bootstrap extends AttestationClient {
    async requestGatewayAttestation(request, capture) {
      if (capture) throw Error("Unexpected TLS binding.");
      return { response: await wire(request) };
    }
  }
  class PrivateClient extends InferenceClient {
    fetchGatewayAttestation() {
      return new Bootstrap({ baseUrl: base }).fetchGatewayAttestation({
        signingAlgo: "ed25519",
        includeSpkiFingerprint: false,
      });
    }
    createGatewayFetch() {
      return wire;
    }
  }
  return new PrivateClient({
    baseUrl: base,
    e2ee: true,
    e2eeVersion: 4,
    signingAlgo: "ed25519",
    gatewayVerification: {
      includeSpkiFingerprint: false,
      policy: { acceptedTcbStatuses: ["UpToDate"] },
      verifiers: { deployment: (d) => checkPins(d, "gateway") },
    },
    modelVerification: {
      policy: { acceptedTcbStatuses: ["UpToDate"], gpuEvidence: "required" },
      verifiers: {
        deployment: (d) => checkPins(d, "model", model),
        gpuEvidence: verifyGpuEvidence(createGpuEvidenceVerifier(), signal),
      },
    },
  });
}

async function verify(client, model, signal) {
  const { models, gateway, verifiedAt } = await client.verify(model);
  signal.throwIfAborted();
  checkWorkerSet(models, model);
  if (
    gateway.deploymentProvenance !== "verified" ||
    !models.length ||
    models.some(
      (m) =>
        m.deploymentProvenance !== "verified" ||
        m.gpuEvidence !== "verified" ||
        m.signer.signingAlgo !== "ed25519" ||
        !m.signingPublicKey,
    )
  )
    throw Error("Missing hardware measurements.");
  return {
    model,
    verifiedAt,
    gateway: gateway.deployment.runtimeMeasurements.composeHash,
    workers: models.map((m) => m.deployment.runtimeMeasurements.composeHash),
  };
}

export async function verifyHardware(model = gpuId) {
  const signal = AbortSignal.timeout(90000);
  return verify(
    createClient(privateTransport(model, signal).wire, model, signal),
    model,
    signal,
  );
}

export async function confidentialChat(
  { model, messages, max_tokens, temperature, top_p },
  signal,
  getMossAccessToken,
) {
  const transport = privateTransport(model, signal, fetch, getMossAccessToken);
  if (!(await transport.available())) throw Error("Quota unavailable.");
  const client = createClient(transport.wire, model, signal);
  await verify(client, model, signal);
  signal.throwIfAborted();
  // Use the SDK's own verified fetch so no OpenAI client retry, environment
  // credential, local request headers or SDK debug logging reaches the relay.
  const response = await client
    .fetch(base + "chat/completions", {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        max_tokens,
        temperature,
        top_p,
        stream: false,
        ...(getGpuModel(model).directAnswer
          ? { chat_template_kwargs: { enable_thinking: false } }
          : {}),
      }),
    })
    .catch((error) => {
      // The NEAR client wraps errors from its transport. Only surface our own
      // fixed denials, never an upstream message or authentication exception.
      if (error?.cause instanceof MossAccessError)
        throw new MossAccessError(error.cause.status);
      throw error;
    });
  if (!response.ok) throw Error("No completion.");
  const result = await response.json();
  signal.throwIfAborted();
  const proof = await client.verifyResponse(result.id);
  signal.throwIfAborted();
  const choice = result.choices?.[0];
  const text = choice?.message?.content;
  if (
    result.model !== model ||
    proof.id !== result.id ||
    proof.signatureKind !== "provider_tee" ||
    !proof.signature.signedText.startsWith(model + ":") ||
    result.choices.length !== 1 ||
    !["stop", "length"].includes(choice.finish_reason) ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 65536
  )
    throw Error("Unverified answer.");
  checkWorkerSet(proof.attestations, model);
  const { prompt_tokens, completion_tokens, total_tokens } = result.usage ?? {};
  const usage =
    [prompt_tokens, completion_tokens, total_tokens].every(
      (v) => Number.isSafeInteger(v) && v >= 0,
    ) && prompt_tokens + completion_tokens === total_tokens
      ? { prompt_tokens, completion_tokens, total_tokens }
      : undefined;
  return {
    text,
    finish: choice.finish_reason,
    receipt: createGpuReceipt(proof),
    usage,
  };
}
