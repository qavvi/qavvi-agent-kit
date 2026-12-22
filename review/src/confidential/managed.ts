import { imageRequest } from "../../shared/gpu-image.js";
import type { MeasuredDeployment } from "@nearai/inference-sdk";
import { checkPins, checkWorkerSet, DeploymentChangedError, EvidenceUnavailableError, verifyGpuEvidence } from "./pins.js";
import { createGpuReceipt, type GpuReceipt } from "./receipt.js";
import {
  gpuId as managedModel,
  isGpuModel,
  getGpuModel,
} from "../../shared/gpu-models.js";

export { managedModel };
const path = "/api/confidential/v1";
type Payload = {
  body: {
    model: string;
    messages: { role: string; content: string }[];
    max_tokens?: number;
  };
};
type Step = (label: string) => void;

export async function managedAvailable(
  signal?: AbortSignal,
  model: string = managedModel,
  credit = false,
  steps: 1 | 2 | 3 = 1,
): Promise<boolean> {
  try {
    if (!isGpuModel(model) || (credit && steps !== 1)) return false;
    const response = await fetch(
      path +
        "/status?model=" +
        encodeURIComponent(model) +
        (credit ? "&credit=1" : steps > 1 ? "&steps=" + steps : ""),
      {
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
          : AbortSignal.timeout(8000),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
      },
    );
    if (!response.ok) return false;
    const status = await response.json();
    return status.available === true && status.model === model;
  } catch {
    return false;
  }
}

async function verified(signal: AbortSignal | undefined, model: string) {
  if (!isGpuModel(model)) throw Error("Unsupported confidential model.");
  signal?.throwIfAborted();
  const { InferenceClient, createGpuEvidenceVerifier, getSdkError } = await import("@nearai/inference-sdk");
  try {
    // One private session for this attempt. No credential is present in client code.
    const client = new InferenceClient({
      baseUrl: new URL(path + "/", location.origin).href,
      e2ee: true,
      e2eeVersion: 4,
      signingAlgo: "ed25519",
      gatewayVerification: {
        policy: { acceptedTcbStatuses: ["UpToDate"] },
        verifiers: {
          deployment: (d: MeasuredDeployment) => checkPins(d, "gateway"),
        },
      },
      modelVerification: {
        policy: { acceptedTcbStatuses: ["UpToDate"], gpuEvidence: "required" },
        verifiers: {
          deployment: (d: MeasuredDeployment) => checkPins(d, "model", model),
          gpuEvidence: verifyGpuEvidence(createGpuEvidenceVerifier(), signal),
        },
      },
    });
    const { models, gateway, verifiedAt } = await client.verify(model);
    signal?.throwIfAborted();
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
      throw Error("Missing measurements");
    return {
      client,
      report: {
        model,
        verifiedAt,
        gateway: gateway.deployment.runtimeMeasurements.composeHash!,
        workers: models.map(
          (m) => m.deployment.runtimeMeasurements.composeHash!,
        ),
      },
    };
  } catch (error) {
    signal?.throwIfAborted();
    const failure = getSdkError(error)?.failure;
    if (failure?.code === "api.http_status" && failure.details.status === 503 &&
        ["gateway_attestation", "model_attestation"].includes(failure.details.resource))
      throw new EvidenceUnavailableError();
    if (error instanceof DeploymentChangedError ||
        (error instanceof Error && error.cause instanceof DeploymentChangedError))
      throw new DeploymentChangedError();
    throw Error(
      "Could not verify NEAR AI hardware and software. No prompt was sent.",
    );
  }
}

export async function verifyManaged(
  signal?: AbortSignal,
  model: string = managedModel,
) {
  return (await verified(signal, model)).report;
}

export async function runManaged(
  plan: Payload,
  signal: AbortSignal | undefined,
  onText: (value: string) => void,
  onStep?: Step,
  onReceipt?: (receipt: GpuReceipt) => void,
  pass?: string,
  onPassDispatch?: () => void,
  jpeg?: string,
): Promise<string> {
  const { model, messages, max_tokens = 1024 } = plan.body;
  if (
    !isGpuModel(model) ||
    !Number.isInteger(max_tokens) ||
    max_tokens < 1 ||
    max_tokens > 2048 ||
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > 17 ||
    messages.some(
      (m) =>
        !m ||
        !["system", "user", "assistant"].includes(m.role) ||
        typeof m.content !== "string" ||
        !m.content.trim(),
    ) ||
    messages.reduce((n, m) => n + m.content.length, 0) > 12000
  )
    throw Error("Check the model and message length.");
  const safe = messages.map(({ role, content }) => ({
    role: role as "user" | "assistant" | "system",
    content,
  }));
  const image = jpeg === undefined
    ? undefined
    : imageRequest(model, safe, max_tokens, jpeg);
  const abort = AbortSignal.timeout(100000);
  const deadline = signal ? AbortSignal.any([signal, abort]) : abort;
  onStep?.("Checking availability");
  if (pass !== undefined && !/^[a-f0-9]{182}\.[a-f0-9]{768}$/.test(pass))
    throw Error("Invalid credit.");
  if (!(await managedAvailable(deadline, model, pass !== undefined))) {
    deadline.throwIfAborted();
    throw Error(
      "NEAR AI is unavailable or the usage limit was reached. No prompt was sent.",
    );
  }
  onStep?.("Verifying Intel or AMD processor reports and NVIDIA GPU evidence");
  const { client } = await verified(deadline, model);
  deadline.throwIfAborted();
  let answer: string;
  try {
    onStep?.("Sending encrypted request");
    deadline.throwIfAborted();
    if (pass !== undefined) onPassDispatch?.();
    const result = await client.chat.completions.create(
      image ?? {
        model,
        messages: safe,
        max_tokens,
        stream: false,
        // Reserve the limited response window for the answer. A reasoning
        // trace can use all 2,048 tokens without returning displayable text.
        ...(getGpuModel(model)?.directAnswer
          ? { chat_template_kwargs: { enable_thinking: false } }
          : {}),
      },
      {
        signal: deadline,
        maxRetries: 0,
        ...(pass ? { headers: { "x-qavvi-pass": pass } } : {}),
      },
    );
    deadline.throwIfAborted();
    onStep?.("Verifying the model signature");
    const receipt = await client.verifyResponse(result.id);
    deadline.throwIfAborted();
    const content = result.choices[0]?.message?.content;
    if (
      receipt.signatureKind !== "provider_tee" ||
      receipt.id !== result.id ||
      receipt.attestations.length === 0 ||
      receipt.attestations.some(
        (a) =>
          a.gpuEvidence !== "verified" || a.deploymentProvenance !== "verified",
      ) ||
      result.model !== model ||
      result.choices.length !== 1 ||
      !["stop", "length"].includes(result.choices[0].finish_reason) ||
      typeof content !== "string" ||
      !content.trim() ||
      content.length > 65536
    )
      throw Error();
    checkWorkerSet(receipt.attestations, model);
    if (!receipt.signature.signedText.startsWith(model + ":")) throw Error();
    if (onReceipt) onReceipt(createGpuReceipt(receipt));
    answer = content;
  } catch {
    deadline.throwIfAborted();
    throw Error(
      "No verified reply from NEAR AI. Qavvi did not retry or switch to another model.",
    );
  }
  onText(answer);
  return answer;
}
