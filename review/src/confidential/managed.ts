import type { MeasuredDeployment } from "@nearai/inference-sdk";
import { checkPins, checkWorkerSet } from "./pins.js";
import { createGpuReceipt, type GpuReceipt } from "./receipt.js";
import { gpuId as managedModel } from "./route.js";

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

export async function managedAvailable(signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(path + "/status", {
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
        : AbortSignal.timeout(8000),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) return false;
    const status = await response.json();
    return status.available === true && status.model === managedModel;
  } catch {
    return false;
  }
}

async function verified(signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    const { InferenceClient } = await import("@nearai/inference-sdk");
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
          deployment: (d: MeasuredDeployment) => checkPins(d, "model"),
        },
      },
    });
    const { models, gateway, verifiedAt } = await client.verify(managedModel);
    signal?.throwIfAborted();
    checkWorkerSet(models);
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
        model: managedModel,
        verifiedAt,
        gateway: gateway.deployment.runtimeMeasurements.composeHash!,
        workers: models.map(
          (m) => m.deployment.runtimeMeasurements.composeHash!,
        ),
      },
    };
  } catch {
    signal?.throwIfAborted();
    throw Error(
      "Could not verify NEAR AI hardware and software. No prompt was sent.",
    );
  }
}

export async function verifyManaged(signal?: AbortSignal) {
  return (await verified(signal)).report;
}

export async function runManaged(
  plan: Payload,
  signal: AbortSignal | undefined,
  onText: (value: string) => void,
  onStep?: Step,
  onReceipt?: (receipt: GpuReceipt) => void,
): Promise<string> {
  const { model, messages, max_tokens = 1024 } = plan.body;
  if (
    model !== managedModel ||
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
  const abort = AbortSignal.timeout(100000);
  const deadline = signal ? AbortSignal.any([signal, abort]) : abort;
  onStep?.("Checking availability");
  if (!(await managedAvailable(deadline))) {
    deadline.throwIfAborted();
    throw Error(
      "NEAR AI is unavailable or the usage limit was reached. No prompt was sent.",
    );
  }
  onStep?.("Verifying Intel and NVIDIA evidence");
  const { client } = await verified(deadline);
  deadline.throwIfAborted();
  let answer: string;
  try {
    onStep?.("Sending encrypted request");
    const result = await client.chat.completions.create(
      { model: managedModel, messages: safe, max_tokens, stream: false },
      { signal: deadline, maxRetries: 0 },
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
      result.model !== managedModel ||
      result.choices.length !== 1 ||
      !["stop", "length"].includes(result.choices[0].finish_reason) ||
      typeof content !== "string" ||
      !content.trim() ||
      content.length > 65536
    )
      throw Error();
    checkWorkerSet(receipt.attestations);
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
